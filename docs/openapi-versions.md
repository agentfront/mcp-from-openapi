# OpenAPI Versions

[Home](../README.md) | [Getting Started](./getting-started.md) | [Configuration](./configuration.md) | [API Reference](./api-reference.md)

---

The library reads Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2 documents. This page is the support matrix: what happens for each declared version, how a Swagger 2.0 document becomes tools, which OpenAPI 3.2 features work today, how the library reports what it could not process, and the gaps that remain.

Three rules explain most of the behaviour:

- **Validation follows the declared version.** The validator applies the rules of the declared `major.minor`. The patch number (and any `-suffix`, as in `3.2.0-rc1`) never changes behaviour: the specification tells tooling to ignore it.
- **Which operations are read follows the declared version too; everything else follows features.** The `query` operation and `additionalOperations` are read only when the document declares OpenAPI 3.2 or newer. Every other construct the library understands (parameter locations, bodies, security, schemas) is processed whatever version the document declares, because real specs are often mislabelled. The one function that decides which operations a document has is `resolveOperationLayout(detectSpecVersion(document))`; the generator, the validator, lint and Arazzo all use it.
- **Swagger 2.0 is converted, not read separately.** A 2.0 document is validated as written with the 2.0 rules, then converted to OpenAPI 3.0 (`upgradeSwagger2`), and the tools are generated from the conversion. There is one generator, so schemas, parameters, security and request building behave for a 2.0 document exactly as for one written in 3.0. See [Swagger 2.0](#swagger-20).

## Declared versions

The version is read from the `openapi` field (or `swagger`, for Swagger 2.0). `generator.getSpecVersion()` and the standalone `detectSpecVersion(document)` report it. `status` is the value in the second column; `family` (`'2.0'`, `'3.0'`, `'3.1'` or `'3.2'`) is the set of rules the document is processed with, and is absent when the document cannot be processed.

| Declared version | `status` | Validation (`validate: true`, the default) | Operations read | With `validate: false` |
| --- | --- | --- | --- | --- |
| `swagger: "2.0"` (the unquoted YAML `2.0`, the number `2`, is read the same) | `supported`, `field: 'swagger'`, `family: '2.0'` | The 2.0 rules (see [Swagger 2.0](#swagger-20)) | The seven 2.0 methods: `get`, `post`, `put`, `patch`, `delete`, `head`, `options` | Converted to OpenAPI 3.0 and generated; needs `dereference: true` |
| `3.0.x` | `supported` | The 3.0 rules | The eight classic methods | Generates |
| `3.1.x` | `supported` | The 3.1 rules | The eight classic methods | Generates |
| `3.2.x` | `supported` | The 3.2 rules | The eight, `query` and `additionalOperations` | Generates |
| `3.N.x` newer than 3.2 (`3.3.0`, `3.10.1`) | `newer-minor` | Valid, checked with the 3.2 rules, plus a `NEWER_OPENAPI_VERSION` warning | As 3.2 | Generates; the warning is in `getDiagnostics()` |
| Another major or minor of Swagger (`swagger: "1.2"`, `"2.1"`) or OpenAPI (`1.0.0`, `2.0.0`, `4.0.0`) | `unsupported` | Rejected with `INVALID_OPENAPI_VERSION` | The eight classic methods | Generates as if it were OpenAPI 3; the error is in `getDiagnostics()` as a warning |
| Not a version string (`3.1`, `banana`, a number, `null`) | `malformed` | Rejected with `INVALID_OPENAPI_VERSION` | The eight classic methods | As above |
| No `openapi` or `swagger` field | `missing` | Rejected with `MISSING_OPENAPI_VERSION` | The eight classic methods | As above |

The eight classic methods are `get`, `post`, `put`, `patch`, `delete`, `head`, `options` and `trace`. A document whose version cannot be processed is only reachable with `validate: false` (validation rejects it otherwise), and it is read exactly as the library read every document before OpenAPI 3.2 support.

A rejection throws a `ParseError` whose message names the first error and whose `context.errors` lists them all:

```typescript
import { OpenAPIToolGenerator, ParseError } from "mcp-from-openapi";

const generator = await OpenAPIToolGenerator.fromJSON({
  swagger: "1.2",
  info: { title: "Pets", version: "1" },
  paths: {},
});

generator.getSpecVersion().status; // 'unsupported'

try {
  await generator.generateTools();
} catch (error) {
  if (error instanceof ParseError) {
    error.message;
    // 'Invalid OpenAPI document: Unsupported version: Swagger "1.2".
    //  Expected Swagger 2.0 or OpenAPI 3.0.x, 3.1.x or 3.2.x (a later 3.x is read with the 3.2 rules)'
    error.context?.errors[0].code; // 'INVALID_OPENAPI_VERSION'
    error.context?.errors[0].path; // '/swagger'
  }
}
```

The factories never validate; the first `generateTools()` or `generateTool()` call does, so loading such a document succeeds and generating from it throws.

### A newer 3.x minor version

A document declaring `3.3.0` is accepted and processed with the 3.2 rules. The version is not an error, because a later minor version is meant to stay compatible, but the library cannot know what it adds:

```typescript
const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.3.0",
  info: { title: "Pets", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: { "/pets": { get: { operationId: "listPets", responses: { 200: { description: "ok" } } } } },
});

generator.getSpecVersion().status; // 'newer-minor'
generator.getSpecVersion().family; // '3.2' (the rules the document is processed with)
(await generator.generateTools()).length; // 1
generator.getDiagnostics().map((d) => `${d.code} ${d.path}`);
// ['NEWER_OPENAPI_VERSION /openapi']
```

A new major version (`4.0.0`) is not treated the same way: a new major may change the structure, so it is rejected.

### Why the declared version decides which operations are read

A `query` operation or an `additionalOperations` map in a document that declares 3.0 or 3.1 is ignored, with one `FEATURE_NEWER_THAN_DECLARED_VERSION` diagnostic for each (per path item). The message says so and what to do: declare OpenAPI 3.2 or later to read it. Two reasons:

- **Existing documents keep their tools.** A 3.0 or 3.1 document that happens to carry a `query` key or an `additionalOperations` key (neither exists in those versions) does not suddenly gain tools.
- **A method filter written for the old methods cannot be bypassed.** An `excludeMethods` list written when only the eight classic methods existed (`['delete']`) keeps meaning what it meant: a 3.0 or 3.1 document cannot add a method the list never named.

On a document that does declare 3.2 or newer, the second point does not hold: `additionalOperations` accepts any HTTP method token, so a new method can be added to the document at any time. **`excludeMethods` is a denylist and cannot cover methods you have not seen.** For a 3.2 document you do not control, prefer `includeMethods` (an allowlist) or `readOnlyOnly: true` (which keeps only operations whose method is safe; an additional method never is), and review `getDiagnostics()` and the tool list when the document changes. See [Configuration](./configuration.md#filtering-operations).

An `in: querystring` parameter is different: it is read in every version, like the other parameter locations. It becomes a whole-query input (see [Whole-query parameters](#whole-query-parameters-in-querystring)), and the operation makes a tool whatever version the document declares. For a document declaring 3.0 or 3.1 the validator adds a `FEATURE_NEWER_THAN_DECLARED_VERSION` warning.

### YAML and quoting

YAML reads an unquoted `openapi: 3.1` as the number `3.1`, which is `malformed`: a version has three parts, so write `openapi: 3.1.0`. An unquoted `swagger: 2.0` is the number `2`, and is recognised as Swagger 2.0. The version is read before any reference is, so a `$ref` in its place is `malformed` too, whatever it names.

A list, a map or a date as a key is its text, as it stands in the document: a template that is not filled in, `version: {{ version }}`, is read as `{ "{ version }": null }`, and no field of an API description has such a key.

A document with both `openapi` and `swagger` is read by its `openapi` field; `swagger` is ignored and a `CONFLICTING_VERSION_FIELDS` warning is recorded.

## Swagger 2.0

Swagger 2.0 (the OpenAPI Specification 2.0, declared with `swagger: "2.0"`) is read by converting the document to OpenAPI 3.0 and generating the tools from the result. The pipeline, in order:

1. Overlays apply to the 2.0 document as written.
2. `$ref`s are resolved: local ones, and references to other files or URLs under the same `refResolution` rules as for any version. This is why a 2.0 document needs `dereference: true` (the default).
3. The dereferenced document is validated with the 2.0 rules (skipped with `validate: false`).
4. `upgradeSwagger2` converts it to OpenAPI 3.0.3, once, at the first `generateTools()`, `generateTool()`, `lint()` or `score()`.
5. Tools are generated from the conversion.

What the conversion could not carry over exactly is recorded in `getDiagnostics()` with the `SWAGGER_*` codes (see [Diagnostics](#diagnostics)). Split documents work: a parameter, response or definition in another file is inline by the time it is converted, and is converted in the context of each operation that uses it.

```typescript
import { OpenAPIToolGenerator } from "mcp-from-openapi";

const generator = await OpenAPIToolGenerator.fromJSON({
  swagger: "2.0",
  info: { title: "Pets", version: "1" },
  host: "api.example.com",
  basePath: "/v2",
  schemes: ["https"],
  paths: {
    "/pets": {
      get: {
        operationId: "listPets",
        parameters: [{ $ref: "#/parameters/Limit" }],
        responses: { 200: { description: "Pets", schema: { type: "array", items: { $ref: "#/definitions/Pet" } } } },
      },
    },
  },
  parameters: { Limit: { name: "limit", in: "query", type: "integer" } },
  definitions: { Pet: { type: "object", properties: { name: { type: "string", "x-nullable": true } } } },
});

generator.getSpecVersion();
// { status: 'supported', field: 'swagger', declared: '2.0', major: 2, minor: 0, family: '2.0', diagnostics: [] }
generator.getDocument().swagger; // '2.0': the document as loaded, its $refs still in place

const [tool] = await generator.generateTools();
generator.getDocument().openapi; // '3.0.3': the conversion the tool was generated from
generator.getDocument().servers; // [{ url: 'https://api.example.com/v2' }]
generator.getDocument().paths["/pets"].get.parameters; // [{ name: 'limit', in: 'query', schema: { type: 'integer' } }]
generator.getSpecVersion().family; // '2.0': the declared version never changes
tool.outputSchema.items.properties.name; // { type: ['string', 'null'] }
```

### The three states of `getDocument()`

`getDocument()` returns the generator's own document, and a Swagger 2.0 document has three states:

1. **As loaded** (after overlays): `swagger: "2.0"`, `$ref`s in place.
2. **Dereferenced, still 2.0**: after `validate()` on a document that references other documents (a `$ref` that does not start with `#`). With only `#` references, `validate()` reads them in a copy, so the document stays in state 1.
3. **Converted**: after the first `generateTools()`, `generateTool()`, `lint()` or `score()`, the OpenAPI 3.0.3 document the tools are generated from.

`getSpecVersion()` reports the declared Swagger 2.0 in every state. `validate()` always validates the 2.0 document, never the conversion, so its paths point into the document you wrote.

### `dereference: false` is refused

The converter reads a dereferenced document, so a 2.0 document loaded with `dereference: false` cannot be read. Every method says so with the same finding, `DEREFERENCE_REQUIRED` at `/swagger`, before it looks at anything else (also with `validate: false`):

| Method | What it does |
| --- | --- |
| `generateTools()`, `generateTool()`, `lint()`, `score()` | Throw a `ParseError` whose message is the finding's and whose `context.errors` is `[{ message, path: '/swagger', code: 'DEREFERENCE_REQUIRED' }]` |
| `validate()` | Does not throw: `{ valid: false, errors: [that one error] }` |
| `getSpecVersion()`, `getDiagnostics()` | Unchanged: the declared version is read as always, and `DEREFERENCE_REQUIRED` is never a `getDiagnostics()` entry |

The message is `A Swagger 2.0 document needs LoadOptions.dereference: true (the default): it is converted to OpenAPI 3.0 once its $refs are resolved. To read no other document, keep dereferencing on and set secureDefaults: true (or refResolution.allowedProtocols: [])`. Reading no other document is what `dereference: false` was usually for: with `secureDefaults: true` or `allowedProtocols: []` a reference to another document is left unresolved, the converter ignores the parameter, response or header that holds it and records `SWAGGER_UNRESOLVED_REFERENCE`, and the tool is still generated. An OpenAPI 3 document with `dereference: false` is unaffected.

### How a document is converted

| Swagger 2.0 | OpenAPI 3.0 result | Diagnostic when it is lossy |
| --- | --- | --- |
| `host`, `basePath`, `schemes` | `servers`: one `<scheme>://<host><basePath>` per `http` or `https` scheme, in any letter case (trailing slashes of `basePath` removed); `ws` and `wss` make none. An operation's own `schemes` become that operation's `servers` when they differ from the root's. See [Servers](#servers-host-basepath-and-schemes) | `SWAGGER_ASSUMED_SCHEME`, `SWAGGER_RELATIVE_SERVER_URL`, `SWAGGER_NOT_CONVERTED` (a `ws` or `wss` scheme); a value that is not a host, a usable path or a scheme list is ignored with `SWAGGER_INVALID_VALUE` |
| `consumes`, `produces` | The media type keys of `requestBody.content` and of each response's `content`. An operation's list replaces the root's; an empty list, or none at all, gives `application/json`. At most 32 distinct media types are kept from one list (see [Limits](#limits)) | `SWAGGER_ASSUMED_MEDIA_TYPE` (`info`, once for requests and once for responses), `SWAGGER_MEDIA_TYPE_LIMIT` |
| `in: body` | `requestBody`: `content[<media type>].schema` for every `consumes` media type, with the parameter's `description`, `required` and `x-` fields. The parameter's `name` is dropped | `SWAGGER_MULTIPLE_BODY_PARAMETERS`: of several, the last of the operation's is the body (the path item's, when the operation has none) |
| `in: formData` | `requestBody` with an object schema (a property per parameter, `required` listing the required ones, `requestBody.required: true` when any is). `multipart/form-data` when a parameter is `type: file`, else `application/x-www-form-urlencoded`; the form media types of a declared `consumes` are used instead when it names any. **A form with a file field is sent only as multipart**: the urlencoded type is left out, whatever `consumes` says, because a file cannot be a urlencoded value. An array field gets an `encoding` entry from its `collectionFormat` (`style` and `explode`), in a urlencoded body and in a multipart one | `SWAGGER_FORM_MEDIA_TYPE_ADDED` (a `consumes` list names no form type, or a form with a file names only urlencoded: the form type is added, multipart for a file), `SWAGGER_BODY_AND_FORM_DATA` (next to a body parameter the body wins and the form parameters are ignored), `SWAGGER_DUPLICATE_FORM_DATA_PARAMETER` (the last wins), `SWAGGER_NOT_CONVERTED` (`allowEmptyValue` has no place in a body property and is dropped), `SWAGGER_INVALID_VALUE` (a form parameter without a usable `name` is dropped) |
| `type: file` | `type: string`, `format: binary`; the mapper entry of a multipart part has `serialization.binary: true` | `SWAGGER_NOT_CONVERTED` when another `format` is replaced; `SWAGGER_FILE_OUTSIDE_FORM_DATA` for a file anywhere but a form parameter or a response schema (converted all the same) |
| `collectionFormat` of an array | In a query: `csv` is `style: form`, `explode: false`; `ssv` is `spaceDelimited`; `pipes` is `pipeDelimited`; `multi` is `form` with `explode: true`. In a path or header: `csv` is `style: simple`. Always written out, `csv` being the 2.0 default | `SWAGGER_UNSUPPORTED_COLLECTION_FORMAT`: `tsv`, and `ssv`, `pipes` or `multi` where 3.0 has no such style, become comma-separated values (`form`/`explode: false` in a query or a form field, `simple` in a path or header); the format of a nested array is ignored. A form field (`in: formData`) has its own row above: `multi` is exploded `form`, `csv` and an omitted format `form` with `explode: false`, `ssv` and `pipes` their delimited styles, in a urlencoded and a multipart body alike |
| Non-body `type`, `format`, `items`, `default`, `enum`, bounds, `pattern`, ... | The parameter's `schema` (an Items Object becomes a schema); `description`, `required`, `allowEmptyValue` and `x-` fields stay on the parameter | |
| `in: path` | Always `required: true`: OpenAPI 3.0 requires it, and the 2.0 schema does too, so a document that omits it or says `false` is a validation error (`PATH_PARAMETER_NOT_REQUIRED`); with `validate: false` the conversion reads the parameter as required | `SWAGGER_INVALID_VALUE` (`A path parameter must be required`) |
| Parameter `example` or `x-example` | The parameter's `example` (`example` wins when a parameter has both); `includeExamples` then puts it in the input schema's `examples` as for any parameter | |
| Response `schema`, `examples`, `headers` | `content[<media type>].schema` for every `produces` media type; `examples` by media type as `example`; each header as a Header Object with a `schema` | `SWAGGER_NOT_CONVERTED` for an example that names a media type the operation does not produce |
| `definitions`, `parameters`, `responses`, `securityDefinitions` | `components.schemas`, `components.parameters` (a body parameter goes to `components.requestBodies`), `components.responses` (`produces` of the root), `components.securitySchemes` (present whenever the document has `securityDefinitions`, `{}` when none converted); `#/definitions/X` becomes `#/components/schemas/X` | An `in: formData` global parameter has no component (`info` `SWAGGER_NOT_CONVERTED`); operations that use it carry it in their request body |
| `basic`, `apiKey`, `oauth2` | `http` with `scheme: basic`; `apiKey` with its `name` and `in`; `oauth2` with one flow holding the URLs it uses and its `scopes`. Flow names: `implicit`, `password`, `application` becomes `clientCredentials`, `accessCode` becomes `authorizationCode`. A missing `scopes` (the official 2.0 schema allows it, 3.0 requires the map) becomes `{}` | `SWAGGER_UNSUPPORTED_SECURITY_SCHEME` for an unknown `type` or `flow` (the scheme is not converted, and an operation that requires it is skipped, see [Security](./security.md#requirements-that-name-an-undefined-scheme)); `SWAGGER_NOT_CONVERTED` for fields that do not apply to the type |
| Schema Object: string `discriminator`, `x-nullable`, a `type` list, a tuple `items`, `additionalItems`, `type: file` | `discriminator: { propertyName }`, `nullable`, one `type` (several types become `anyOf`, `"null"` becomes `nullable: true`), `items: {}`, no `additionalItems`, a binary string | `SWAGGER_NOT_CONVERTED` for a tuple `items`, for `additionalItems` (dropped: OpenAPI 3.0 has no such keyword. Draft-04 reads it only beside a tuple `items`, and the tuple is replaced by `items: {}`, so the converted schema accepts any items: with `items: [{ type: 'string' }]` and `additionalItems: false`, `['a', 1]` was invalid and is valid after the conversion. Without a tuple the keyword constrained nothing) and for a `type` that names nothing but `null` (dropped) |
| `trace`, `query`, `additionalOperations` in a Path Item | Not converted: Swagger 2.0 has none of them, so they make no tool | `FEATURE_NEWER_THAN_DECLARED_VERSION` (a warning, also from the validator) |
| `info`, `tags`, `externalDocs`, `security`, every `x-` extension | Carried over unchanged | A field Swagger 2.0 does not define in that object is not converted: `SWAGGER_UNKNOWN_FIELD` (`info`) |

The conversion also accepts a few things the official schema forbids, rather than refusing them: a value of the wrong kind is reported (`SWAGGER_INVALID_VALUE`) and skipped or replaced as the message says, and a `$ref` left in the document (only possible when references were not read) is `SWAGGER_UNRESOLVED_REFERENCE` and the object holding it is ignored. A diagnostic about an object that several operations share (a global parameter, response or definition) is reported once, where it was first found.

The Schema Object row also holds without the conversion: `x-nullable`, `type: file` and a string `discriminator` are read by `toJsonSchema` in every version (see [Swagger constructs in any document](#swagger-constructs-in-any-document)), so a 3.x document that carries them is read the same way.

### Limits

A 2.0 document states `consumes`, `produces` and path-level parameters once, and they apply to every operation that does not override them; the OpenAPI 3.0 form spells each one out in every request body and response. A few hundred KB of 2.0 text, with a root `consumes` list of thousands of media types and thousands of operations, could therefore be converted into gigabytes. An object that many places share, such as one path item under many paths, is read again for each of them. Two limits keep the conversion bounded:

| Limit | Value | What happens past it |
| --- | --- | --- |
| Distinct media types kept from one `consumes` or `produces` list (`MAX_MEDIA_TYPES_PER_LIST`) | 32 | The first 32, in order and without duplicates, are kept and the rest ignored: one `SWAGGER_MEDIA_TYPE_LIMIT` warning for the document says how many lists were cut and how many media types were dropped |
| Entries the conversion creates in the maps it builds (`MAX_CONVERSION_ENTRIES`): media types of request bodies and responses, form `encoding` entries, response headers and form body properties. With them, the entries of an object or list each time it is read again | 1,000,000 | The conversion is abandoned. `generateTools()`, `generateTool()`, `lint()` and `score()` throw a `ParseError` whose `context` is `{ code: 'SWAGGER_CONVERSION_TOO_LARGE', maxEntries: 1000000 }` (the same error on every later call), and `getDiagnostics()` has the `SWAGGER_CONVERSION_TOO_LARGE` warning. The standalone `lintDocument` does not throw: it returns one `swagger-conversion-too-large` error finding with `path` `''`. `upgradeSwagger2` returns `tooLarge: true` and a document with no paths |

```typescript
const media = Array.from({ length: 40 }, (_, index) => `application/vnd.example.v${index}+json`);
const generator = await OpenAPIToolGenerator.fromJSON({
  swagger: "2.0",
  info: { title: "Media", version: "1" },
  host: "api.example.com",
  schemes: ["https"],
  consumes: media,
  paths: {
    "/x": {
      post: {
        operationId: "x",
        parameters: [{ name: "body", in: "body", schema: { type: "object" } }],
        responses: { 200: { description: "ok" } },
      },
    },
  },
});
await generator.generateTools();
Object.keys(generator.getDocument().paths["/x"].post.requestBody.content).length; // 32
generator.getDiagnostics().map((d) => `${d.code} ${d.path}`); // ['SWAGGER_MEDIA_TYPE_LIMIT /consumes']
```

`upgradeSwagger2(document, { maxEntries })` takes a smaller budget (never a larger one than `MAX_CONVERSION_ENTRIES`), for a caller that wants its own bound.

### Servers: `host`, `basePath` and `schemes`

A 2.0 document with no `host` describes an API on the host that serves the document, and one with no `schemes` uses the scheme it was retrieved with. The library knows neither unless it knows where the document was retrieved from: the final URL of `fromURL` (after redirects), or `LoadOptions.documentUri`. An `http` or `https` URI supplies the host (with its port) and the scheme; its user information is never used. Any other URI (a `file:` URL, which is what `fromFile` records) supplies nothing.

| Document | `metadata.servers` | Diagnostic |
| --- | --- | --- |
| `host` and `schemes` | One URL per `http` or `https` scheme, in the order written (`HTTPS` is `https`; a scheme listed twice is one server) | |
| `host`, no `schemes`, or `schemes` that holds only `ws` and `wss` | The scheme of the retrieval URI when it is a web one | `SWAGGER_ASSUMED_SCHEME` and `https`, when there is none; `SWAGGER_NOT_CONVERTED` for each `ws` or `wss` in `schemes` |
| No `host`, retrieved from a web URI (`fromURL`, or `documentUri`) | That URI's host and port, with `schemes` or else its scheme | None from the converter. The validator's `NO_SERVERS` warning, which does not know the retrieval URI, is still recorded |
| No `host`, no web retrieval URI (`fromJSON` or `fromYAML` without `documentUri`, `fromFile`) | The relative URL `<basePath>`, or `/`; `schemes` cannot apply and is ignored (`SWAGGER_NOT_CONVERTED` says so for an operation's own `schemes`, once) | `SWAGGER_RELATIVE_SERVER_URL` |

`ws` and `wss` are valid `schemes` in Swagger 2.0 (for WebSocket endpoints), but an HTTP operation is never sent over them, so they make no server (`SWAGGER_NOT_CONVERTED`: `schemes` lists "wss" (WebSocket), which an HTTP operation is never sent over; no server is made for it). A `schemes` entry that is none of `http`, `https`, `ws` and `wss` is ignored with `SWAGGER_INVALID_VALUE`.

**`basePath`** must start with `/` (the 2.0 schema says so) and be a path a server URL can carry unchanged, so that every tool URL means what the document says. It is unusable when it is not a string, holds `{` or `}` (OpenAPI 3 reads them as a server variable), whitespace or a control character, `?` or `#` (a query or a fragment), a backslash, or a `.` or `..` segment (written as is or percent-encoded), which URL parsers remove:

| `basePath` | Validation (`validate: true`, the default) | With `validate: false` |
| --- | --- | --- |
| `/v2` or `/v2/` | Valid; the trailing slashes are removed (`https://api.example.com/v2`) | Same |
| `v2` (no leading `/`) | `ParseError`: `INVALID_BASE_PATH` at `/basePath`: `basePath must start with "/", found "v2"` | `/` is prepended (`https://api.example.com/v2`), with a `SWAGGER_INVALID_VALUE` warning |
| `/a b`, `/a?x`, `/{v}`, `/a/../b`, or not a string (`5`) | `ParseError`: `INVALID_BASE_PATH` at `/basePath` with the reason | The `basePath` is dropped (the server is `https://api.example.com`), with a `SWAGGER_INVALID_VALUE` warning |

A relative server URL is not usable on its own: `buildHttpRequest` refuses it (`Base URL must be http(s) or empty; received '/v2'`) until you give it a `baseUrl` (which replaces the whole server URL, `basePath` included) or load the document with `documentUri`. `LoadOptions.baseUrl` replaces the server URLs as for any document, but the diagnostics stay.

```typescript
import { OpenAPIToolGenerator, buildHttpRequest } from "mcp-from-openapi";

const spec = {
  swagger: "2.0",
  info: { title: "Pets", version: "1" },
  basePath: "/v2",
  paths: { "/pets": { get: { operationId: "listPets", responses: { 200: { description: "Pets" } } } } },
};

const relative = await OpenAPIToolGenerator.fromJSON(spec);
const [tool] = await relative.generateTools();
tool.metadata.servers; // [{ url: '/v2' }]
relative.getDiagnostics().map((d) => d.code); // ['NO_SERVERS', 'SWAGGER_RELATIVE_SERVER_URL']
buildHttpRequest(tool, {}, { baseUrl: "https://api.example.com/v2" }).url; // 'https://api.example.com/v2/pets'

const located = await OpenAPIToolGenerator.fromJSON(spec, { documentUri: "https://api.example.com/swagger.json" });
(await located.generateTools())[0].metadata.servers; // [{ url: 'https://api.example.com/v2' }]
located.getDiagnostics().map((d) => d.code); // ['NO_SERVERS']
```

### What validation checks

`validate()` and the first generation check a 2.0 document with the rules of the 2.0 text and its official JSON Schema. The checks that differ from OpenAPI 3:

- **Version.** `swagger` must be `"2.0"` (the number `2` of an unquoted YAML `2.0` is accepted). Another value is `INVALID_OPENAPI_VERSION` at `/swagger`.
- **Operations.** The seven 2.0 methods. `trace`, `query` and `additionalOperations` in a Path Item are not read and each gets one `FEATURE_NEWER_THAN_DECLARED_VERSION` warning.
- **`responses`** is required and may not be empty (`NO_RESPONSES`). A response without a `description` is not rejected.
- **Parameter locations** are `path`, `query`, `header`, `formData` and `body` (`INVALID_PARAMETER_IN` for any other: `cookie` and `querystring` do not exist in 2.0).
- **A body parameter needs `schema`, every other parameter needs `type`** (`MISSING_PARAMETER_SCHEMA`). A `schema` on a non-body parameter is the same error.
- **Body rules the official schema cannot express**, checked per operation across its own and its path item's parameters: at most one `in: body` parameter (`SWAGGER_MULTIPLE_BODY_PARAMETERS`) and none next to an `in: formData` one (`SWAGGER_BODY_AND_FORM_DATA`). They are errors here; with `validate: false` the converter reports the same codes as warnings and uses the body parameter.
- **`basePath`** must start with `/` and be usable in a URL (`INVALID_BASE_PATH` at `/basePath`; see [Servers](#servers-host-basepath-and-schemes)).
- **Path parameters** must be `required: true` (`PATH_PARAMETER_NOT_REQUIRED`), as in the official schema. The conversion makes every `in: path` parameter required whatever it says (`validate: false` gets a `SWAGGER_INVALID_VALUE` warning for one that did not).
- **Local parameter references** are `#/parameters/<name>`.
- **Warnings.** `NO_SERVERS` at `/host` when there is no `host`, and `NO_SECURITY_SCHEMES` when `security` is declared without `securityDefinitions`.

A parameter `name` that is a number or a boolean is read as its text with a `PARAMETER_NAME_NOT_STRING` warning, and one that is an array or an object is `INVALID_PARAMETER_NAME`, in every version. The rules shared with OpenAPI 3 (path parameters must be defined, `info.title` and `info.version`, paths start with `/`) are unchanged. See [What validation checks per version](#what-validation-checks-per-version).

### Which diagnostic points where

A Swagger 2.0 document is read twice, so a diagnostic's `path` would be ambiguous. Every entry of `getDiagnostics()` that has a `path` therefore carries `document` (`SpecDiagnostic.document`; absent for every other document, and on an entry without a `path`):

- **`'source'`**: `path` points into the 2.0 document as you wrote it (`generator.getDocument()` before generation, or the file). This is every validator warning, every converter finding (`SWAGGER_*`) and every finding generation records about a construct that exists in the 2.0 document, parameters included: the generator names a parameter by its index in the 2.0 `parameters` list (`/paths/~1pets/post/parameters/1`), not by the index it has in the conversion, where `in: body` and `in: formData` parameters no longer sit in `parameters`. A message may still say `components.securitySchemes` where the 2.0 document says `securityDefinitions`.
- **`'converted'`**: `path` points into the OpenAPI 3.0 conversion (`getDocument()` once generation has run), for a construct only the conversion has, such as a request body. No finding of the library points there today; the value exists so that one can without a reader having to guess.

A finding is therefore reported once. A repeated parameter that sits next to a body parameter is one `DUPLICATE_PARAMETER`, at its 2.0 index, from whichever stage found it first. A finding about a body conflict (`SWAGGER_MULTIPLE_BODY_PARAMETERS`, `SWAGGER_BODY_AND_FORM_DATA`) points at the operation's `parameters` (`/paths/~1pets/post/parameters`), where the competing parameters are.

The converter groups what it finds: a kind of finding that occurs in several places is one diagnostic at the first place, and its message ends with `(in N places: <first three> and N more)`:

```typescript
// three operations with a `collectionFormat: tsv` array in a query
generator.getDiagnostics().map((d) => [d.code, d.path, d.document]);
// [['SWAGGER_UNSUPPORTED_COLLECTION_FORMAT', '/paths/~1a/get/parameters/0/collectionFormat', 'source']]
generator.getDiagnostics()[0].message;
// '`collectionFormat: tsv` has no OpenAPI 3.0 equivalent for an `in: query` parameter; the array is sent as
//  comma-separated values (`style: form`, `explode: false`) (in 3 places: /paths/~1a/get/parameters/0/collectionFormat,
//  /paths/~1a/get/parameters/1/collectionFormat, /paths/~1b/get/parameters/0/collectionFormat)'
```

### Lint

`generator.lint()` converts the document first and lints the OpenAPI 3.0 form, so its findings are those of the tools the document generates, labelled with the same method and path. It throws the `ParseError` of [`dereference: false`](#dereference-false-is-refused) for a document loaded that way. The standalone `lintDocument(document)` converts a 2.0 document the same way (its conversion diagnostics are not reported); pass it a dereferenced document, as `generator.lint()` does, because a `$ref` left in it is not followed. When the conversion is abandoned at `MAX_CONVERSION_ENTRIES` (see [Limits](#limits)) there is no operation to lint, and `lintDocument` never throws and never reports a clean document: it returns ONE finding, severity `error`, code `swagger-conversion-too-large`, `path` `''` (it names the whole document, not an operation), with `counts` `{ error: 1, warning: 0, info: 0 }`. `generator.lint()` throws the `ParseError` that generation throws (`context.code` `SWAGGER_CONVERSION_TOO_LARGE`) instead.

### The converter on its own

`upgradeSwagger2(document, options?)` is the conversion the generator applies, exported for callers who want the OpenAPI 3.0 document itself. It takes a **dereferenced** document and returns `{ document, diagnostics, parameterIndexes }` (and `tooLarge: true` when it gave up, see [Limits](#limits)).

```typescript
import { upgradeSwagger2 } from "mcp-from-openapi";

const { document, diagnostics } = upgradeSwagger2(
  {
    swagger: "2.0",
    info: { title: "Uploads", version: "1" },
    basePath: "/v1",
    paths: {
      "/files": {
        post: {
          operationId: "upload",
          consumes: ["multipart/form-data"],
          parameters: [
            { name: "file", in: "formData", type: "file", required: true },
            { name: "tags", in: "formData", type: "array", items: { type: "string" }, collectionFormat: "tsv" },
          ],
          responses: { 201: { description: "Stored" } },
        },
      },
    },
  },
  { documentUri: "https://api.example.com/swagger.json" },
);

document.openapi; // '3.0.3'
document.servers; // [{ url: 'https://api.example.com/v1' }]
document.paths["/files"].post.requestBody;
// { content: { 'multipart/form-data': {
//     schema: { type: 'object',
//       properties: { file: { type: 'string', format: 'binary' }, tags: { type: 'array', items: { type: 'string' } } },
//       required: ['file'] },
//     encoding: { tags: { style: 'form', explode: false } } } },
//   required: true }
diagnostics.map((d) => `${d.severity} ${d.code} ${d.path}`);
// ['warning SWAGGER_UNSUPPORTED_COLLECTION_FORMAT /paths/~1files/post/parameters/1/collectionFormat']
```

- **Options.** `documentUri` (an absolute URI) supplies the host and the scheme the 2.0 text says come from where the document was retrieved (an `http` or `https` URI both; a `ws` or `wss` one only the host; user information never). Without it, the server of the document above is the relative `/v1` (`SWAGGER_RELATIVE_SERVER_URL`). `maxEntries` lowers the budget of [Limits](#limits) (it can not raise it). `options` that is `null`, not an object, or holds a value of the wrong kind is read as absent; so do the `options` of `listOperations` and `getOperation`.
- **`parameterIndexes`.** A `WeakMap` from each `parameters` list of the converted document (a Path Item's or an Operation's) to the index each of its entries has in the source list. The indexes differ where `in: body` and `in: formData` parameters became the request body; the generator uses it so that a finding about a parameter names its place in the 2.0 document.
- **Total and pure.** It never throws for any document: a value of the wrong kind is reported and skipped. The input is never mutated; schemas, examples and `info` are shared with the result by reference, so cycles and sharing survive. A value that is not an object gives an empty OpenAPI 3.0 document and a `SWAGGER_INVALID_VALUE` warning, and one that does not declare Swagger 2.0 is converted as if it did, with `SWAGGER_VERSION_NOT_2_0` (check `detectSpecVersion(document).family === '2.0'` first). The generator never produces that code.
- **Linear.** Each source object is converted once per context it is used in, and nothing recurses, so a deep or cyclic schema converts.
- **Types.** `OAS20` holds the Swagger 2.0 object types (`OAS20.SwaggerObject`, ...); `OAS30.OpenAPIObject` is the result's type. `OAS20` is not part of the cross-version unions (`OpenAPIDocument`, ...) because a 2.0 document is never read as such. `UpgradeSwagger2Options`, `UpgradeSwagger2Result`, `MAX_MEDIA_TYPES_PER_LIST` and `MAX_CONVERSION_ENTRIES` are exported too.

### Swagger constructs in any document

Three Swagger 2.0 spellings are normalised by `toJsonSchema` whatever version the document declares, because real 3.x documents carry them and converters leave them behind:

| In a schema | Becomes |
| --- | --- |
| `x-nullable: true` or `false`, without a `nullable` keyword | Read as `nullable` (so `true` makes the type a union with `null`); the extension is dropped. A schema with `nullable` of its own is left alone |
| `type: file` (or `file` in a `type` list) | `type: string`, `format: binary`, so the property is a file part |
| `discriminator: "kind"` (a string) | `discriminator: { propertyName: "kind" }` |

The before and after for a 3.x document that carries them is in [Swagger constructs honoured in OpenAPI 3 documents](#swagger-constructs-honoured-in-openapi-3-documents).

### What is not the same as writing the API in OpenAPI 3

The same API written in Swagger 2.0 and in OpenAPI 3.0, 3.1 and 3.2 gives identical tools (the repository's lending-library test API, `e2e/fixtures/supplementary/equivalence`, is written five times, once as one file and once over twelve files, and all five generate the same ten tools). The two languages cannot say everything in the same words, and these are the differences a tool can show:

- **A body parameter's name is dropped.** OpenAPI 3 request bodies have no name. A body whose schema is an object is flattened into one input per property, as in OpenAPI 3; any other body (an array, a string) is one input called `body` (`wholeBody`), whatever the 2.0 parameter was called.
- **Media types appear only where something uses them.** An operation with no body has no `consumes`, and a response with no schema has no `produces`, in the conversion. A document that declares no list, or an empty one, gets `application/json` (`SWAGGER_ASSUMED_MEDIA_TYPE`, as an `info` note). `components.responses` and `components.requestBodies` use the root `consumes` and `produces`; operations are converted with their own lists, because references are resolved first, so a global response used by an operation that overrides `produces` is served in that operation's media types.
- **`type: file` and `format: binary` are not the same statement**: 2.0 `file` is a type only a form parameter or a response may have; the binary string can be anywhere.
- **`collectionFormat` defaults to `csv`** and the conversion writes it out; `tsv` has no 3.0 style and is sent comma-separated (`SWAGGER_UNSUPPORTED_COLLECTION_FORMAT`).
- **Form parameters are properties of a body.** Their `in` is gone, `requestBody.required` is derived (true when a form parameter is required; 2.0 cannot say a form as a whole is optional), and the only Encoding Object a conversion writes is the `style` and `explode` of an array field, from its `collectionFormat`: the `contentType` and `headers` of a multipart part have no 2.0 spelling. A global `formData` parameter has no component. A form with a file field is multipart only.
- **One 2.0 `oauth2` definition is one flow.** The scheme becomes one entry of `flows` (`application` is `clientCredentials`, `accessCode` is `authorizationCode`), and a definition with no `scopes` gets `scopes: {}`. A 3.x scheme could hold several flows; a converted one never does.
- **`servers` follow `host`, `basePath` and `schemes`**: one `basePath` for every scheme, and a relative server without a `host` and a retrieval URI (above).
- **`discriminator`** is a name in 2.0 and an object in 3.0; no `mapping` is written, because the 2.0 value (the definition's own name) is the 3.0 default.

The remaining differences are in the version members themselves (`swagger: "2.0"` against `openapi: "3.x"`) and in documents split over files, which are equal to their single-file form only once their references are resolved, as the library always does first.

## What validation checks per version

The validator ([API Reference](./api-reference.md#validator)) differs by version in these rules; the 2.0 column is explained in [What validation checks](#what-validation-checks):

| Rule | 2.0 | 3.0 | 3.1 | 3.2 |
| --- | --- | --- | --- | --- |
| An operation must have `responses` (`NO_RESPONSES`) | Required | Required | Optional | Optional |
| Parameter locations (`INVALID_PARAMETER_IN`) | `path`, `query`, `header`, `formData`, `body` | `path`, `query`, `header`, `cookie` | Same as 3.0 | Adds `querystring` |
| What describes a parameter (`MISSING_PARAMETER_SCHEMA`) | `schema` for `in: body`, `type` for the others | `schema` or `content` | Same as 3.0 | Same as 3.0; an `in: querystring` parameter needs `content` |
| One body per operation (`SWAGGER_MULTIPLE_BODY_PARAMETERS`, `SWAGGER_BODY_AND_FORM_DATA`) | At most one `in: body` parameter, none next to `in: formData` | Does not apply: `in: body` is an `INVALID_PARAMETER_IN` error | Same as 3.0 | Same as 3.0 |
| `basePath` (`INVALID_BASE_PATH`) | Starts with `/` and usable in a URL | Does not apply (`servers`) | Same as 3.0 | Same as 3.0 |

Where `responses` is present it must not be empty, in any version. A parameter `name` that is an array or an object is an `INVALID_PARAMETER_NAME` error in every version; one that is a number or a boolean is read as its text, with a `PARAMETER_NAME_NOT_STRING` warning.

Constructs from a newer version are not errors in an older document; they are warnings:

- a `query` operation, or `additionalOperations`, in a document declaring 3.0 or 3.1: not read, so not validated either (the document is valid even if the ignored `additionalOperations` is malformed), and one `FEATURE_NEWER_THAN_DECLARED_VERSION` warning each;
- an `in: querystring` parameter in a document declaring 3.0 or 3.1: a `FEATURE_NEWER_THAN_DECLARED_VERSION` warning instead of `INVALID_PARAMETER_IN`. The operation still makes a tool: the generator reads the location in every version;
- `$self` in a document declaring 3.0 or 3.1: a `FEATURE_NEWER_THAN_DECLARED_VERSION` warning. The field is not read, so references resolve as if it were absent.

Other constructs a version added (`webhooks`, ...) are not checked against the declared version.

The validator reads exactly the operations the generator turns into tools (`resolveOperationLayout`), so it also applies these rules:

- at most one `in: querystring` parameter per operation (`MULTIPLE_QUERYSTRING_PARAMETERS`), never together with `in: query` parameters (`QUERYSTRING_WITH_QUERY_PARAMETERS`), and it must declare `content` with a media type, not `schema` (`QUERYSTRING_PARAMETER_WITHOUT_CONTENT`). The path item's parameters count with the operation's, after an operation-level parameter has overridden a path-level one with the same name and location. These are errors in every version, because the generator reads the location in every version. With `validate: false` the generator enforces the same three rules itself: the operation makes no tool, and the code is recorded in `getDiagnostics()`;
- a parameter's `content` should hold exactly one usable media type, and not sit next to a `schema` (`INVALID_PARAMETER_CONTENT`, a warning that says what generation does instead: it uses one media type, ignores a `content` that is empty or not a map, uses `schema` when there is one, reads a media type that is not an object as one with no schema, and does not read an `itemSchema` in it), and a parameter list (a path item's, or an operation's) should not repeat a `name` and `in`, a header name in any case (`DUPLICATE_PARAMETER`, a warning: the last one is used);
- in a document declaring 3.2 or newer, `additionalOperations` must be an object (`ADDITIONAL_OPERATIONS_NOT_OBJECT`), each key must be an HTTP method token (`INVALID_METHOD_TOKEN`), and no key may be the upper-case name of a method that has its own field, such as `GET` or `QUERY` (`DUPLICATE_FIXED_METHOD`);
- in a document declaring 3.2 or newer, `$self` must be a string in the form of a URI reference (RFC 3986) without a fragment (`INVALID_SELF`, an error). The rules the generator adds before it uses `$self` as a base (no user information, an `http`, `https` or `file` scheme, ...) depend on where the document was read from, which the validator does not know, so they are generator diagnostics (`REFUSED_SELF`, `UNRESOLVABLE_SELF`) and never validation errors.

Findings of the operation walk that are errors or warnings when validating:

| Code | When validating |
| --- | --- |
| `OPERATION_NOT_OBJECT` | **Error**: a method field or an `additionalOperations` value is not an object (`get: "x"`, `LINK: null`). A fixed field holding `null` is skipped without a finding, as it always was |
| `ADDITIONAL_OPERATIONS_NOT_OBJECT`, `INVALID_METHOD_TOKEN`, `DUPLICATE_FIXED_METHOD` | **Error**: the specification forbids each |
| `PATH_ITEM_NOT_OBJECT` | Warning: `"/pets": null` holds no operations |
| `METHOD_CASE_VARIANT` | Warning: an `additionalOperations` key such as `post` or `Get` is allowed by the specification, but this library sends every case of a standard method upper-cased, so only the fixed field serves it; the key is ignored |
| `REFUSED_METHOD` | Warning: `CONNECT` is a valid method the library never sends; the key is ignored |

An error message from the walk is the finding without its "the operation is ignored" clause, since a rejected document is not generated.

The validator does not enforce every difference between the versions. For example, a document without `paths` is valid in every version (it gets a `NO_PATHS` warning).

## OpenAPI 3.2 features

| Status | Meaning |
| --- | --- |
| Supported | Works as described |
| Not yet (planned) | The feature is read from the document without error, but the library does not act on it as the specification says; the row states what happens instead |
| Typed only | The feature is part of the TypeScript types (`OAS32`) and passes through generation without any behaviour of its own |

| Feature | Status | What happens today |
| --- | --- | --- |
| `query` operation | Supported | In a document declaring 3.2 or newer it becomes a tool. `metadata.method` is `'query'`, it is annotated read-only and idempotent, and `buildHttpRequest` sends `QUERY`. In a 3.0 or 3.1 document it is ignored with a `FEATURE_NEWER_THAN_DECLARED_VERSION` diagnostic |
| `additionalOperations` | Supported | In a document declaring 3.2 or newer, each usable key becomes a tool. `metadata.method` is the key as written (`'LINK'`), and `buildHttpRequest` sends it as written. Annotated like `POST`. Keys that are not HTTP method tokens, `CONNECT`, and keys that are a case variant of a method with its own field are ignored with a diagnostic. In a 3.0 or 3.1 document the whole map is ignored with one `FEATURE_NEWER_THAN_DECLARED_VERSION` diagnostic per path item |
| Parameter `in: querystring` | Supported | One input whose value is the whole query string, serialized in the media type of its `content`. The mapper entry has `type: 'query'` and `wholeQuery: true`. Whatever version the document declares the operation makes a tool; in 3.0 or 3.1 the validator also warns (`FEATURE_NEWER_THAN_DECLARED_VERSION`). At most one per operation, never with `in: query` parameters, and it must use `content`: the validator rejects a document that breaks a rule, and with `validate: false` the operation makes no tool and the diagnostic is recorded (`generateTool()` throws a `GenerationError`). See [Whole-query parameters](#whole-query-parameters-in-querystring) |
| Media Type `itemSchema` in a response (streams such as `text/event-stream`) | Supported | Reported in `metadata.responseStream` with `responseHints.streaming`, never as `outputSchema`: a media type with only `itemSchema` contributes nothing to it. The stream's media type is the first one with `itemSchema` in document order, chosen apart from the output schema's, so JSON and `text/event-stream` in one response give both. Read whatever version the document declares. See [Streaming responses](#streaming-responses) |
| Media Type `itemSchema` in a request body (a streamed upload) | Not yet (planned) | The body is left out: the tool takes no body input, and `UNSUPPORTED_STREAMING_REQUEST_BODY` is recorded |
| `$self` | Supported | In a document declaring 3.2 or newer it is the document's identity: a `$ref` to it is resolved from the document, with no fetch, and a Security Requirement key can name the document's schemes by it. It does not move where relative `$ref`s are read from: that is the retrieval URI (the URL or file the document was loaded from, or `documentUri`), and `$self` is the base of reads only for a document with no retrieval URI. A `$self` that breaks a rule is ignored with `INVALID_SELF` (also a validation error), `REFUSED_SELF` or `UNRESOLVABLE_SELF`; in a 3.0 or 3.1 document it is ignored with `FEATURE_NEWER_THAN_DECLARED_VERSION`. It never changes `servers`, and every URL built from it passes the same checks as an absolute `$ref`. The `$self` of a referenced document is not read. See [The `$self` Field](./ssrf-prevention.md#the-self-field) |
| Security scheme named by URI in a Security Requirement | Supported | In a document declaring 3.2 or newer, a key that is not a component name and resolves to this document with the fragment `/components/securitySchemes/<name>` is that scheme. A scheme of another document is not fetched: its Security Requirement object cannot be satisfied, so it is dropped (with every scheme it names) and `UNRESOLVED_SECURITY_SCHEME` is recorded. If every requirement of an operation is dropped, the operation makes no tool (`UNSATISFIABLE_SECURITY`). See [Security](./security.md#schemes-named-by-uri-openapi-32) |
| `style: cookie` on a cookie parameter | Supported | `buildHttpRequest` writes `name=value` pairs separated by `; ` with the values as given (RFC 6265 cookie-octets only). An exploded array repeats the name (`color=blue; color=black`), an exploded object is one cookie per property (`R=100; G=200`; a property may not name another cookie the tool sends), and an array or object with `explode: false` throws a `RequestBuildError`. Read whatever version the document declares; a cookie parameter without `style: cookie` is serialized as before. See [Request Builder](./request-builder.md#cookies-and-style-cookie) |
| Response `summary` (and the now-optional `description`) | Supported | `summary` is the description of the output schema when the response has no `description` (and the schema has none). A response with neither gets an output schema with no description |
| Example `dataValue` | Supported | With `includeExamples`, `dataValue` is used in preference to `value` |
| Example `serializedValue`, `externalValue` | Typed only | Read without error. Neither is used as an example value: they hold a serialization or a link, not the data |
| Server `name` | Supported | Copied to `metadata.servers[].name` when it is a string, and kept when `baseUrl` replaces the URL. `metadata.servers[]` carries `url`, `name`, `description` and `variables` |
| Security scheme `deprecated`, `oauth2MetadataUrl`, OAuth `deviceAuthorization` flow | Typed only | Read without error. They do not appear in `metadata.security` |
| Tag `parent`, `kind`, `summary` | Typed only | Read without error. `includeTags` and `excludeTags` match the tag names an operation lists, not its ancestors |
| Discriminator `defaultMapping`, XML `nodeType`, `components.mediaTypes`, `prefixEncoding` / `itemEncoding` | Typed only | Read without error. A `$ref` to a component media type is read like any other `$ref`, with `dereference: false` too when it stays in the document; `xml` is dropped from converted schemas as before |

Webhooks and `components.pathItems` (3.1 and later) describe requests that the API sends to the client, so they make no tools.

### `query` and `additionalOperations`

A Path Item can hold operations in the fixed fields `get`, `post`, `put`, `patch`, `delete`, `head`, `options`, `trace` and, from 3.2, `query`, and in the 3.2 `additionalOperations` map, whose keys are HTTP methods that have no field (`LINK`, `PURGE`, `M-SEARCH`). The document must declare 3.2 or newer for the last two to be read.

```typescript
import { OpenAPIToolGenerator, buildHttpRequest } from "mcp-from-openapi";

const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.2.0",
  info: { title: "Files", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/files/search": {
      query: {
        operationId: "searchFiles",
        requestBody: {
          content: { "application/json": { schema: { type: "object", properties: { q: { type: "string" } } } } },
        },
        responses: { 200: { description: "Matches" } },
      },
    },
    "/files/{id}": {
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      additionalOperations: { LINK: { responses: { 204: { description: "Linked" } } } },
    },
  },
});

const tools = await generator.generateTools();
tools.map((t) => [t.name, t.metadata.method, t.annotations?.readOnlyHint]);
// [['searchFiles', 'query', true], ['LINK_files_By_id', 'LINK', false]]

const search = tools.find((t) => t.metadata.method === "query")!;
const request = buildHttpRequest(search, { q: "report" });
request.method; // 'QUERY'
request.url; // 'https://api.example.com/files/search'
request.body; // '{"q":"report"}'

const link = tools.find((t) => t.metadata.method === "LINK")!;
buildHttpRequest(link, { id: "7" }).method; // 'LINK'
```

- **Order.** Paths are sorted. Within a path: the eight classic methods in their usual order, then `query`, then the `additionalOperations` keys sorted by code unit (`LINK` before `lock`).
- **`metadata.method`.** The lowercase field name for a fixed method (`'get'`, `'query'`), the `additionalOperations` key exactly as written otherwise. HTTP methods are case-sensitive, so `LINK` and `Link` are two operations and two tools. `isStandardMethod(method)` tells the two kinds apart.
- **Keys that are ignored.** An `additionalOperations` key that is the upper-case name of a standard method (`GET`, `QUERY`) is forbidden by the specification (`DUPLICATE_FIXED_METHOD`). Another case of one (`post`, `Get`) is allowed by the specification, but the library sends every case of a standard method upper-cased, so it could not send that operation as written: it is ignored with `METHOD_CASE_VARIANT`, and the fixed field serves the method. `CONNECT` in any case (`REFUSED_METHOD`) and a key that is not an HTTP method token (`INVALID_METHOD_TOKEN`) are ignored too.
- **Names.** Without an `operationId`, the name is `<method>_<path>` as for any operation: `query_search`, `LINK_files_By_id`. The method keeps its case; `-` is a valid character in a tool name, so `M-SEARCH` stays as is. See [Naming Strategies](./naming-strategies.md).
- **Annotations.** `query` is safe and idempotent, like `GET`. An `additionalOperations` method has no known semantics, so it gets the conservative `POST` profile (not read-only, destructive, not idempotent). `readOnlyOnly: true` therefore keeps `query` tools and drops the additional ones, whatever an extension says. See [Annotations & Extensions](./annotations.md).
- **Exact matching.** An additional method is found only exactly as written, everywhere: `generateTool('/files/{id}', 'LINK')` finds `LINK` but `'link'` does not, an `includeMethods` entry must be `'LINK'` (an `excludeMethods` entry matches in any case, so the document cannot pass it by spelling `Link`), an Arazzo `operationPath` must end in `additionalOperations/LINK`, and `getOperation` follows the same rule. A standard method matches in any case (`'GET'`, `'Query'`).
- **Filters.** `excludeMethods` is a denylist; see the note above on why `includeMethods` or `readOnlyOnly` are the safer filters for a 3.2 document that can add arbitrary methods. See [Configuration](./configuration.md#filtering-operations).
- **On the wire.** `buildHttpRequest` sends a standard method upper-cased and an additional one as written, and refuses `CONNECT`. See [Request Builder](./request-builder.md).
- **Arazzo.** `operationPath` accepts `#/paths/<path>/additionalOperations/<METHOD>`. See [Arazzo Workflows](./arazzo.md).

To walk operations the same way yourself, use `listOperations(pathItem, { layout })` and `getOperation(pathItem, method, { layout })` with `layout: resolveOperationLayout(detectSpecVersion(document))` ([API Reference](./api-reference.md#operations-and-versions)) rather than indexing a path item with a method name: they read own properties only, so a method or path named `constructor` never resolves to something inherited. Without a `layout` they read every place an operation can be, whatever the document declares.

### Whole-query parameters (`in: querystring`)

A parameter `in: querystring` holds the entire query string, serialized by the media type of its `content`. The generator makes it one input whose mapper entry has `type: 'query'` and `wholeQuery: true` (the counterpart of `wholeBody`); `key` is the parameter's name, which is not sent.

```typescript
import { OpenAPIToolGenerator, buildHttpRequest } from "mcp-from-openapi";

const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.2.0",
  info: { title: "Search", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/search": {
      get: {
        operationId: "search",
        parameters: [
          {
            name: "filters",
            in: "querystring",
            required: true,
            content: {
              "application/x-www-form-urlencoded": {
                schema: {
                  type: "object",
                  properties: { color: { type: "string" }, size: { type: "array", items: { type: "string" } } },
                },
              },
            },
          },
        ],
        responses: { 200: { description: "ok" } },
      },
    },
  },
});
const [tool] = await generator.generateTools();

tool.inputSchema.properties.filters;
// { type: 'object', properties: { color: ..., size: ... },
//   'x-parameter-location': 'query',
//   'x-parameter-content-type': 'application/x-www-form-urlencoded',
//   'x-parameter-whole-query': true }

tool.mapper[0];
// { inputKey: 'filters', type: 'query', key: 'filters', required: true,
//   serialization: { contentType: 'application/x-www-form-urlencoded' }, wholeQuery: true }

buildHttpRequest(tool, { filters: { color: "blue", size: ["S", "M"] } }).url;
// 'https://api.example.com/search?color=blue&size=S&size=M'
```

- **Rules.** An operation has at most one such parameter (counting the path item's), never together with `in: query` parameters, and it must define `content` with a media type, not `schema`. The validator rejects a document that breaks a rule (`MULTIPLE_QUERYSTRING_PARAMETERS`, `QUERYSTRING_WITH_QUERY_PARAMETERS`, `QUERYSTRING_PARAMETER_WITHOUT_CONTENT`). With `validate: false` the generator skips the operation instead and records the same code; `generateTool()` for it throws a `GenerationError` whose context has `path`, `method` and `pointer`. A `content` with several media types is read as for any parameter (`INVALID_PARAMETER_CONTENT`).
- **Any version.** The location is read whatever version the document declares; a 3.0 or 3.1 document gets a `FEATURE_NEWER_THAN_DECLARED_VERSION` warning from the validator.
- **Serialization.** Form, JSON and other media types, query credentials and the pitfalls of post-processing the URL are in [Request Builder](./request-builder.md#whole-query-parameters).

### Streaming responses

A Media Type Object of a response can declare `itemSchema`, the schema of each item of a sequential media type such as `text/event-stream` or `application/jsonl`. The generator reports it in `metadata.responseStream` and never as the output schema: an MCP tool that declares an output schema must return its result as structured content, which an unbounded stream is not.

```typescript
const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.2.0",
  info: { title: "Events", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/events": {
      get: {
        operationId: "events",
        responses: {
          200: {
            description: "Event stream",
            content: {
              "text/event-stream": {
                itemSchema: {
                  type: "object",
                  required: ["data"],
                  properties: { event: { type: "string" }, data: { type: "string" }, id: { type: "string" } },
                },
              },
            },
          },
        },
      },
    },
  },
});
const [tool] = await generator.generateTools();

tool.outputSchema; // undefined
tool.metadata.responseStream;
// { statusCode: 200, contentType: 'text/event-stream',
//   itemSchema: { type: 'object', required: ['data'], properties: { event: ..., data: ..., id: ... } } }
tool.metadata.responseHints; // { streaming: true }
```

Which response and media type are used (the first media type with `itemSchema` in document order, independent of the output schema's), the item schema's processing, and the output schema of an operation that streams on one status code and returns JSON on another are in [Response Schemas](./response-schemas.md#streaming-responses). A request body that declares only `itemSchema` is not supported (`UNSUPPORTED_STREAMING_REQUEST_BODY`).

## Diagnostics

`generator.getDiagnostics()` returns what the generator noticed without failing, in the order it was first noticed, each finding once:

```typescript
const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.1.0",
  info: { title: "Search", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/search": {
      get: { operationId: "listSearches", responses: { 200: { description: "ok" } } },
      query: { operationId: "search", responses: { 200: { description: "Matches" } } },
    },
  },
});
const tools = await generator.generateTools();
tools.map((t) => t.name); // ['listSearches']: the 3.1 document has no `query` operation

for (const diagnostic of generator.getDiagnostics()) {
  console.log(diagnostic.severity, diagnostic.code, diagnostic.path);
  console.log(`  ${diagnostic.message}`);
}
// warning FEATURE_NEWER_THAN_DECLARED_VERSION /paths/~1search/query
//   The `query` operation needs OpenAPI 3.2 or later, but the document declares OpenAPI "3.1.0",
//   so it is ignored (no tool); declare OpenAPI 3.2 or later to read it
```

Each entry is `{ severity, code, message, path?, document? }`. `path` is a JSON Pointer (RFC 6901) into the document; `document` is set only for a Swagger 2.0 document and says which of its two documents `path` points into (see [Which diagnostic points where](#which-diagnostic-points-where)). `severity` is `'warning'` for everything except what needs no change of the document, which is `'info'`: `RECURSIVE_SCHEMA`, and three Swagger 2.0 conversion notes that change nothing a tool does (`SWAGGER_UNKNOWN_FIELD`, `SWAGGER_ASSUMED_MEDIA_TYPE`, and `SWAGGER_NOT_CONVERTED` for a global `in: formData` parameter). Validation *errors* are not diagnostics: they throw a `ParseError` (see [Error Handling](./error-handling.md)).

The list grows as the generator works:

1. **On load**: each overlay action (`LoadOptions.overlays`) whose target matched nothing, a problem with the declared version (a 3.x minor newer than 3.2, both `openapi` and `swagger`, a version that cannot be processed), why `$self` is ignored when the document has one that is, and a retrieval URI that is too long to be used. The declared version itself is not a diagnostic: `getSpecVersion()` reports it.
2. **At the first generation with `validate: true`**: the validator's warnings, and a `RECURSIVE_SCHEMA` for each schema that contains itself.
3. **Swagger 2.0 only, at the first generation, `lint()` or `score()`, after validation**: what the conversion to OpenAPI 3.0 could not carry over exactly (the `SWAGGER_*` codes, and `FEATURE_NEWER_THAN_DECLARED_VERSION` for a `trace`, `query` or `additionalOperations` field). It runs with `validate: false` too. Their `path` points into the 2.0 document.
4. **While generating**: everything the generator skips or ignores. `generateTools()` walks every path; `generateTool()` records the findings of the path item and operation it builds. For a Swagger 2.0 document a finding about a parameter names the parameter's index in the 2.0 document (see [Which diagnostic points where](#which-diagnostic-points-where)).

With `validate: false` the second stage records only what is wrong with the schemas and the document's own server URLs (`INVALID_SCHEMA`, `RECURSIVE_SCHEMA`, `UNRESOLVED_REFERENCE` in a schema, `INVALID_SERVER_URL`). `generator.validate()` returns its own `ValidationResult` and does not add to the list.

`DIAGNOSTIC_CODES` (exported, with the type `DiagnosticCode`) is the one registry of every code `getDiagnostics()` can carry. The values never change once released.

| Code | Emitted when | Stage |
| --- | --- | --- |
| `NEWER_OPENAPI_VERSION` | `openapi` declares a 3.x minor version newer than 3.2 | Load |
| `CONFLICTING_VERSION_FIELDS` | The document has both `openapi` and `swagger`; `swagger` is ignored | Load |
| `INVALID_OPENAPI_VERSION` | The version cannot be processed: another major or minor of Swagger (`1.2`, `2.1`) or OpenAPI, a malformed value. Recorded as a warning even when validation then rejects the document | Load |
| `MISSING_OPENAPI_VERSION` | The document declares no version | Load |
| `NO_PATHS` | The document defines no paths | Validation |
| `NO_OPERATIONS` | A path item holds no operation the declared version reads (it may hold only ignored ones) | Validation |
| `NO_OPERATION_ID` | An operation has no `operationId`; its tool name comes from the method and path | Validation |
| `DUPLICATE_OPERATION_ID` | Two operations share an `operationId`, which must be unique; `path` is the second one's `operationId` | Validation |
| `NO_SERVERS` | The document defines no servers (Swagger 2.0: no `host`; it warns even when `fromURL` or `documentUri` will supply one, because the validator does not know the retrieval URI) | Validation |
| `NO_SECURITY_SCHEMES` | The document has `security` but no `components.securitySchemes` (Swagger 2.0: no `securityDefinitions`) | Validation |
| `FEATURE_NEWER_THAN_DECLARED_VERSION` | A `query` operation or `additionalOperations` in a document declaring 3.0 or 3.1: it is not read, so it makes no tool. Also `$self` in such a document (not read: references resolve as if it were absent), and, when validating, an `in: querystring` parameter (it is read all the same: the operation makes a tool), and, in a Swagger 2.0 document, a `trace`, `query` or `additionalOperations` field in a Path Item, which Swagger 2.0 does not define (not converted, so it makes no tool) | Load (`$self`), validation, conversion, generation |
| `PATH_ITEM_NOT_OBJECT` | A path item is not an object (`"/pets": null`); it holds no operations | Validation, generation |
| `OPERATION_NOT_OBJECT` | A method field, or an `additionalOperations` value, is not an object; it is ignored | Generation (validation: error) |
| `ADDITIONAL_OPERATIONS_NOT_OBJECT` | `additionalOperations` is not an object; it is ignored | Generation (validation: error) |
| `INVALID_METHOD_TOKEN` | An `additionalOperations` key is not an HTTP method token (it has a space, is empty, ...); the operation is ignored | Generation (validation: error) |
| `DUPLICATE_FIXED_METHOD` | An `additionalOperations` key is the upper-case name of a method that has its own field (`GET`, `QUERY`); the operation is ignored and only the field is read | Generation (validation: error) |
| `METHOD_CASE_VARIANT` | An `additionalOperations` key is another case of a method that has its own field (`post`, `Get`); allowed by the specification, but the library sends such a method upper-cased, so the key is ignored | Validation, generation |
| `REFUSED_METHOD` | An `additionalOperations` key is `CONNECT` (any case), which opens a tunnel instead of sending a request; the operation is ignored | Validation, generation |
| `INVALID_SELF` | `$self`, in a document declaring 3.2 or newer, is not a string, is not a URI reference (a space or a non-ASCII character), or has a fragment. It is ignored; the validator rejects the document | Load (validation: error) |
| `REFUSED_SELF` | `$self` has user information, a scheme other than `http`, `https` or `file`, is a `file:` URI naming a host or in a document retrieved over the network, or is longer than 2,048 characters (or resolves to a longer URI). It is ignored; the message gives the reason without quoting the value | Load |
| `UNRESOLVABLE_SELF` | `$self` is a relative reference and the document has no usable retrieval URI to resolve it against (`fromJSON` or `fromYAML` without `documentUri`, or a retrieval URI too long to be used). It is ignored | Load |
| `BASE_URI_TOO_LONG` | The URI the document was retrieved from (the final URL of `fromURL` after redirects, or the `file:` URL of `fromFile`) is longer than 2,048 characters, so it is not used: a reference to the document by that URI is not recognised as local, and a relative reference to another document fails the load (rule `base-too-long`). No `path` | Load |
| `OVERLAY_TARGET_UNMATCHED` | The target of an action in `LoadOptions.overlays` matched nothing when its turn came (a renamed path, a typo, a node an earlier action removed), so the action changed nothing; the load goes on, as the Overlay Specification says. One per action; the message names the overlay (its place in the list and its title), the action's place in it, both counted from 0, and the target (see [Curation](./curation.md#overlays)). No `path` | Load |
| `SWAGGER_VERSION_NOT_2_0` | `upgradeSwagger2` was given a document that does not declare Swagger 2.0; it is converted as if it did. A standalone-converter code: the generator never converts such a document | Conversion |
| `SWAGGER_INVALID_VALUE` | A field holds a value of the wrong kind, or an impossible one (a `host` with a scheme or a path, a `basePath` without a leading `/` (it is added) or one a server URL cannot carry (it is dropped), a `schemes` entry other than `http`, `https`, `ws` and `wss`, a `consumes` that is not a list of media types, a parameter without a usable `name` and `in` (an `in: formData` one is dropped), a body parameter without a `schema`, an `in: path` parameter that is not `required: true` (converted as required), ...); it is ignored or replaced as the message says | Conversion |
| `SWAGGER_UNKNOWN_FIELD` | **`info`.** An object holds fields Swagger 2.0 does not define there (other than `x-` extensions); the message names the first three and they are not converted | Conversion |
| `SWAGGER_NOT_CONVERTED` | A construct has no OpenAPI 3.0 equivalent and is dropped or approximated as the message says: a tuple `items`, `additionalItems`, a `type` of nothing but `null`, `allowEmptyValue` on a form property, a `format` replaced because the type is `file`, a response example for a media type the operation does not produce, a security-scheme field that does not apply to its type, an operation's `schemes` when there is no host to apply them to, a `ws` or `wss` entry of `schemes` (no server is made for it). **`info`** for a global `in: formData` parameter, which OpenAPI 3.0 cannot hold as a component | Conversion |
| `SWAGGER_UNRESOLVED_REFERENCE` | A `$ref` is left in a document the converter expects dereferenced (references were not read: `secureDefaults`, `allowedProtocols: []`, or a standalone call), or a schema `$ref` points outside `#/definitions/`. The parameter, response, header or security scheme that holds it is ignored; a schema reference is kept as written | Conversion |
| `SWAGGER_RELATIVE_SERVER_URL` | No usable `host` and no `http` or `https` retrieval URI: the server URL is the relative `basePath` (or `/`), and `schemes` cannot apply | Conversion |
| `SWAGGER_ASSUMED_SCHEME` | A `host` but no `http` or `https` in `schemes` (none, or only `ws` and `wss`), and no web retrieval URI to take the scheme from: `https` is assumed | Conversion |
| `SWAGGER_ASSUMED_MEDIA_TYPE` | **`info`.** No `consumes` (or `produces`) applies to a body: `application/json` is assumed for it and for every other such body. Reported once for request bodies and once for responses | Conversion |
| `SWAGGER_FORM_MEDIA_TYPE_ADDED` | An operation has `in: formData` parameters but its `consumes` names neither `application/x-www-form-urlencoded` nor `multipart/form-data`: one is added (multipart with a file field, else urlencoded). Also an operation with a `type: file` field whose `consumes` names only urlencoded: the body is multipart, since a file cannot be a urlencoded value | Conversion |
| `SWAGGER_MULTIPLE_BODY_PARAMETERS` | An operation has more than one `in: body` parameter (the path item's included); the last one is the body. `path` is the operation's `parameters` | Conversion (validation: error) |
| `SWAGGER_BODY_AND_FORM_DATA` | An operation has both `in: body` and `in: formData` parameters; the body parameter is the body and the form parameters are ignored. `path` is the operation's `parameters` | Conversion (validation: error) |
| `SWAGGER_DUPLICATE_FORM_DATA_PARAMETER` | Two `in: formData` parameters of one list share a name; the last one is used | Conversion |
| `SWAGGER_UNSUPPORTED_COLLECTION_FORMAT` | A `collectionFormat` OpenAPI 3.0 cannot express where it is used (`tsv`; `ssv`, `pipes` or `multi` in a path or header; anything but `csv` in a response header; one on a nested array); the fallback the message states applies. A form field never needs it for `multi`, `csv`, `ssv` or `pipes`: they have a style in both form media types | Conversion |
| `SWAGGER_FILE_OUTSIDE_FORM_DATA` | `type: file` outside an `in: formData` parameter or a response schema (a query parameter, a header, an Items Object); converted to a binary string anyway | Conversion |
| `SWAGGER_UNSUPPORTED_SECURITY_SCHEME` | A security definition of an unknown `type`, or an `oauth2` whose `flow` is not `implicit`, `password`, `application` or `accessCode`; the scheme is not converted, so a requirement that names it is dropped with `UNRESOLVED_SECURITY_SCHEME`, and an operation left with no requirement is skipped (`UNSATISFIABLE_SECURITY`), whether or not other schemes exist (see [Security](./security.md#requirements-that-name-an-undefined-scheme)) | Conversion |
| `SWAGGER_MEDIA_TYPE_LIMIT` | A `consumes` or `produces` list holds more than `MAX_MEDIA_TYPES_PER_LIST` (32) distinct media types; the first 32 of each are kept. One diagnostic for the document, which says how many lists and media types; `path` is the first list cut | Conversion |
| `SWAGGER_CONVERSION_TOO_LARGE` | The conversion would create, or read again, more than `MAX_CONVERSION_ENTRIES` (1,000,000) entries and is abandoned: `generateTools()`, `generateTool()`, `lint()` and `score()` throw a `ParseError` (see [Limits](#limits)). `path` is the root (`''`) | Conversion |
| `UNRESOLVED_SECURITY_SCHEME` | A Security Requirement object names a scheme that `components.securitySchemes` does not define, and that (in a 3.2 or newer document) is not a URI naming a scheme of this document: a scheme in another document is not read. One diagnostic per missing scheme; the whole object is dropped | Generation |
| `INVALID_SECURITY_REQUIREMENT` | A Security Requirement is not an object; it is dropped. Or one [cannot be read](#fields-of-another-type-than-the-specification-gives-them): the scopes it gives a defined scheme (`{ read: true }`), or the `scheme` of an `http` scheme it names (`['basic']`, `2024`; one that is absent, `null`, `0`, `false` or `""` is `bearer`); the operation makes no tool, whatever other requirements it has. Also an operation's `security` that is not a list (`false`, `{}`, `"x"`): the document's requirements apply, as for an operation without `security` | Generation |
| `UNSATISFIABLE_SECURITY` | Every Security Requirement of an operation was dropped, so no way to authenticate is known; the operation makes no tool | Generation |
| `UNSUPPORTED_SECURITY_SCHEME` | A Security Requirement names a scheme the library cannot send: a `type` that is none of `apiKey`, `http`, `oauth2`, `openIdConnect`, `mutualTLS` (exactly), or an `apiKey` whose `in` is none of `query`, `header`, `cookie`, that has no `name`, or that is sent in a header the HTTP client or a proxy sets (`Host`, `Content-Type`, `X-Forwarded-*`, ...). The whole object is dropped, like one naming an undefined scheme. As an `info`: a `mutualTLS` scheme, which the HTTP client applies, so the tool has no input for it | Generation |
| `INVALID_RESPONSE_KEY` | A key of an operation's `responses` is no status code (three digits from `100` to `599`), range (`2XX`, any case) or `default` (`200 `, `0200`, `+200`, `20`), or repeats a range in another case (`2xx` after `2XX`); the response is ignored | Generation |
| `TOOL_GENERATION_FAILED` | `generateTools()` could not build a tool for an operation, for a reason no other code names; the message holds the error. `generateTool()` throws it instead | Generation |
| `UNRESOLVED_REFERENCE` | A parameter or request body is a reference that was not resolved: the operation makes no tool. With `dereference: true`, it is a reference to another document that was not read, as under `secureDefaults`; with `dereference: false`, one to another document, to nothing or round in a circle (the message says which, see [Without dereferencing](./configuration.md#without-dereferencing)). A response left as a reference is ignored and the tool is still made; so is a media type, whose schema is then not read (of a request body: the tool takes no body input). A path item that is still a reference makes no tools, with this warning at the path. Also a `$ref` within the document that leads to nothing, at its own place: a schema there is read as `{}` ([more](#a-ref-to-a-name-of-a-schema)) | Generation; for a `$ref` that leads to nothing, validation and generation with `validate: false` |
| `PARAMETER_IGNORED` | A parameter is not an input of the tool: a header parameter the HTTP client, a credential or a proxy sets (`Accept`, `Content-Type` and `Authorization`, which OpenAPI says to ignore; `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Cookie`, `Forwarded`, `X-Forwarded-*`, the method-override headers, ...), a parameter sent where a credential of the operation is sent (same location and name; a header name in any case), or a path parameter the path has no template expression for (its value would never be sent; the path is the parameter's). Also a name the request body requires but does not describe, when it allows no other property (`additionalProperties: false`) or a reference that was not read may describe it ([more](#a-name-a-body-requires-without-describing-it-is-an-input)). The tool is still made | Generation |
| `UNSUPPORTED_PARAMETER_LOCATION` | A parameter has an `in` the generator does not map to a request (an `in: body` in an OpenAPI 3 document, a missing `in`); the operation makes no tool. The `in: body` and `in: formData` parameters of a Swagger 2.0 document are converted first and never reach it | Generation |
| `MULTIPLE_QUERYSTRING_PARAMETERS` | An operation has more than one `in: querystring` parameter (the path item's included); the operation makes no tool | Generation (validation: error) |
| `QUERYSTRING_WITH_QUERY_PARAMETERS` | An operation has an `in: querystring` parameter and `in: query` parameters (the path item's included); the operation makes no tool | Generation (validation: error) |
| `QUERYSTRING_PARAMETER_WITHOUT_CONTENT` | An `in: querystring` parameter has no `content` holding a media type (it must not use `schema`); the operation makes no tool | Generation (validation: error) |
| `INVALID_PARAMETER_CONTENT` | A parameter's `content` cannot be read as OpenAPI defines it: several media types (one is used), none or not a map (ignored), alongside a `schema` (`schema` is used; for `in: querystring`, `content`), a media type that is not an object, or one with `itemSchema` (not read for a parameter). Generation alone also reports a media type left as an unresolved `$ref` | Validation, generation |
| `COOKIE_CONTENT_NOT_SENDABLE` | A cookie parameter sent as JSON (`content` with a JSON media type) whose schema allows a string, an object or an array (or has none): their JSON text holds `"` or `,`, which a cookie value cannot carry, so only a number, boolean or `null` can be sent. The tool is still made | Generation |
| `QUERYSTRING_WITH_QUERY_CREDENTIAL` | A whole-query parameter serialized as anything but `application/x-www-form-urlencoded` (no name=value pairs) in an operation whose security scheme sends an API key in the query. One per scheme; `buildHttpRequest` refuses a call using it. The tool is still made | Generation |
| `DUPLICATE_PARAMETER` | A parameter list (a path item's or an operation's) repeats a `name` and `in` (a header name in any case, an `in: querystring` parameter exactly); the last one is used and each earlier one is ignored | Validation, generation |
| `PARAMETER_NAME_NOT_STRING` | A parameter's `name` is a number or a boolean (YAML reads an unquoted `2024` or `true` so): it is read as its text (`"2024"`), in every version | Validation, generation |
| `INVALID_PARAMETER_NAME` | A parameter's `name` is absent, `null`, `''`, an array or an object, so it cannot be sent: the operation makes no tool. A validation error too (`MISSING_PARAMETER_NAME` for an absent, `null` or empty name) | Generation (validation: error) |
| `INVALID_FIELD_TYPE` | A field has another type than the specification gives it (`summary: 2024`, `operationId: 2024` or an empty `summary:` in YAML): the tool is made without it, or with what can be read of it; for a `requestBody`, or its `content`, that is not an object it takes no body input; for `parameters` that are not a list there is no tool, unless they are `null`, `0`, `false`, `''` or `{}`, which are read as absent ([the list](#fields-of-another-type-than-the-specification-gives-them)) | Validation, generation: `summary`, `description` (of a response too), `requestBody` and its `content`, a parameter's `style`, `explode` and `allowReserved`. Generation alone: `tags`, `paths`, the scopes of a Security Requirement, a `scheme` of an `http` security scheme that is `0` or `false`. The other fields: generation (validation: error) |
| `INVALID_SCHEMA` | A mistake in a schema: a keyword with a value JSON Schema does not allow (`type: int`), which is left out, or something else where a schema belongs, such as `null` for an empty `name:` in YAML, which is read as `{}` or left out where `{}` could refuse values (`not`, `if`, `contains`, ...). The message says which ([more](#a-mistake-in-a-schema-costs-its-keyword-not-the-tools)). `path` is where the document wrote it (`/components/schemas/Pet/properties/name`), once however many operations use the schema; when references to other documents were read, its first place in the dereferenced document | Validation; generation with `validate: false` |
| `RECURSIVE_SCHEMA` | **`info`**, as the document is correct; not in the result of `validate()`. A schema contains itself, directly or through others (a category with a list of categories). A tool describes it once and accepts any value where it comes again; the message says where that is. Once for each schema a tool comes back to, at its own place, at most 100 | First generation, also with `validate: false` |
| `INVALID_SERVER_URL` | A server URL of the document, a path item or an operation has a query or a fragment, also from the default of a variable. OpenAPI does not allow it: the path of an operation is added to the end of the URL, where it would be a part of the query or fragment. `buildHttpRequest` refuses such a URL (`INVALID_BASE_URL`): pass a `baseUrl` without one. With `LoadOptions.baseUrl` no request uses the document's servers, and there is no warning. The message does not show the URL, which can hold a password or a key | Validation; generation with `validate: false` |
| `PATH_FRAGMENT_IGNORED` | The key of a path has a fragment (`/bucket#acl`), which some documents write to tell two operations of one path apart. The tools are made; a request never sends the fragment. The query of a key (`/feed?format=json`) is sent, so there is no diagnostic for it | Validation; generation with `validate: false` |
| `REQUIRED_INPUT_ACCEPTS_NOTHING` | A required input of a tool (a parameter, a body property, a whole body) has a schema that accepts no value (`false`, or `{ not: {} }`), so no call can succeed. The tool is still made | Generation |
| `UNSUPPORTED_STREAMING_REQUEST_BODY` | A request body's media type declares only `itemSchema` (a streamed upload); the tool takes no body input | Generation |
| `REQUEST_BODY_WITHOUT_MEDIA_TYPE` | A request body's `content` lists no media type; the tool takes no body input | Generation |
| `SCHEMA_DEPTH_REDUCED` | A tool's input, output or stream item schema exceeds `maxSchemaNodes` at `maxSchemaDepth`, so it is cut at the deepest depth where it fits; the message names the schema and the depth. The tool is still made (see [maxSchemaNodes](./configuration.md#maxschemanodes)) | Generation |
| `EXAMPLES_OMITTED` | Examples of a tool's input, output or stream item schema are left out: one must not show a `readOnly` (input) or `writeOnly` (output) value, and the examples and their schemas repeat or contain each other so much that finding these values takes more steps than `maxSchemaNodes` allows. The tool is still made (see [includeExamples](./configuration.md#includeexamples)) | Generation |
| `UNREADABLE_REFERENCE` | **A validation error only, never a `getDiagnostics()` entry.** `generator.validate()` returns it, instead of throwing, for a `$ref` it cannot read (refused by a `refResolution` rule, missing, not JSON or YAML, a pointer that leads nowhere, ...). `message` is the `ParseError` message of generation without its prefix; `path` is the JSON Pointer of the `$ref` when it is in the document itself | `validate()` result |
| `DEREFERENCE_REQUIRED` | **A validation error only, never a `getDiagnostics()` entry.** A Swagger 2.0 document loaded with `dereference: false`, which the conversion cannot read. `generator.validate()` returns it; generation, `lint()` and `score()` throw a `ParseError` that carries it in `context.errors`. `path` is `/swagger` | `validate()` result, `ParseError` |
| `DIAGNOSTICS_TRUNCATED` | The list reached `MAX_DIAGNOSTICS`; findings after it were not recorded, and the message counts the warnings and the infos left out (see [Limits and escaping](#limits-and-escaping)). Or the schemas hold more than 100 mistakes, more than 100 of them contain themselves, or more than 100 fields in parameters and responses have a wrong type: the message counts those not listed | Last entry; for the others, after the 100 `INVALID_SCHEMA`, `RECURSIVE_SCHEMA` or `INVALID_FIELD_TYPE` entries |

The table lists every code of `DIAGNOSTIC_CODES`: the spec layer's own (`SPEC_DIAGNOSTIC_CODES`: the declared version, the Path Item walk, the Swagger 2.0 conversion) and the generator's. Three things to know when reading it:

- **Two codes are validation errors only and never a `getDiagnostics()` entry:** `UNREADABLE_REFERENCE` and `DEREFERENCE_REQUIRED`, both returned by `generator.validate()` (the second also thrown by generation). `INVALID_SELF` is both an error of `validate()` and a warning recorded at load. `INVALID_FIELD_TYPE` is a warning of `validate()` for an operation's `summary`, `description` and `requestBody` and an error for other fields; as a `getDiagnostics()` entry it is always a warning.
- **"Validation: error"** means the validator rejects the document for that finding (see [What validation checks per version](#what-validation-checks-per-version)); the diagnostic exists when generation runs with `validate: false`. When validating, the codes marked "Validation, generation" are warnings and reach `getDiagnostics()`; with `validate: false`, generation records them itself.
- **The other validation errors are not in the registry.** `MISSING_INFO`, `MISSING_TITLE`, `MISSING_VERSION`, `INVALID_PATH_FORMAT`, `NO_RESPONSES`, `MISSING_PATH_PARAMETER`, `INVALID_PARAMETER`, `MISSING_PARAMETER_NAME`, `MISSING_PARAMETER_IN`, `INVALID_PARAMETER_IN`, `PATH_PARAMETER_NOT_REQUIRED`, `MISSING_PARAMETER_SCHEMA`, `INVALID_SECURITY_SCHEME` and `INVALID_BASE_PATH` (Swagger 2.0) only ever appear in a `ValidationResult` or in the `context.errors` of the `ParseError` that a failed validation throws; `generator.getDiagnostics()` never carries them (see [API Reference](./api-reference.md#validator)).

### Fields of another type than the specification gives them

YAML reads `operationId: 2024` as a number and an empty `summary:` as `null`. Generation reads such a field as described here and records an `INVALID_FIELD_TYPE` warning with the field's place. In an OpenAPI 3.x document, a field in this table never makes a tool that asks for fewer inputs, scopes or credentials than can be read: where it cannot be read without that, there is no tool.

| Field that has another type | How it is read |
| --- | --- |
| `operationId` | Absent: the tool is named after its method and path, `metadata.operationId` is left out, and `includeOperations` does not match the operation. What takes operations out still sees a number or a boolean: `excludeOperations` matches it as the document has it (`"2024"`, `"007"`, `"true"`), and `filterFn` receives its text (`"2024"`). `validate()` refuses the document |
| `summary`, `description` of an operation | Absent. A warning of `validate()` too |
| `parameters` of an operation or a path item | **The operation makes no tool.** `0`, `false`, `""` and `{}` hold nothing and are read as absent. `validate()` refuses the document, except for `0`, `false` and `""` |
| `style`, `explode`, `allowReserved` of a parameter | A map or a list is absent, so the value is written as is usual for its `in`. Anything else is passed on as it is. A warning of `validate()` too |
| `tags` of an operation | A text, a number or a boolean is one tag, its text (`tags: pets`). Of a text with commas (`tags: internal, beta`) the parts are tags, and the whole text. Of a map, each text it holds is a tag, and each key that is not `false`, so the tag filters and `filterFn` find `internal` in `{ internal: null }` and in `{ name: internal }`. An entry of the list that is not text is read the same way. What holds no name is left out |
| A response of a status code or range | A response without content. `validate()` refuses the document |
| `description` of a response | Absent: the `summary` of the response describes the output of the tool, if there is one. A warning of `validate()` too, one for each response, however many operations refer to it. `null` (an empty `description:` in YAML) gives none |
| The scopes of a Security Requirement | A text is one scope (`security: [{ login: read }]`). `true`, `0`, `false`, `""` and `{}` name no scope, so the tool asks for the credential without scopes. In a list, a number is its text, a list is its texts, and a map names its keys (`- read: Read pets` in YAML). For anything else (`{ login: { read: true } }`) the operation makes no tool, whatever other requirements it has, `{}` included (`INVALID_SECURITY_REQUIREMENT`). A scheme the document does not define is another case: the requirement is dropped (`UNRESOLVED_SECURITY_SCHEME`) |
| `scheme` of an `http` security scheme | `null`, `0`, `false` and `""` are read as absent, which is `bearer`. Any other value is not guessed: an operation with a requirement that names the scheme makes no tool, as for scopes that cannot be read (`INVALID_SECURITY_REQUIREMENT`) |
| `paths` | Absent: the document makes no tools |

`null` for a list (an empty `tags:` in YAML) is an empty list and gives no warning. `filterFn` and `toolNameGenerator` receive the operation read this way, and its other fields as the document has them (`deprecated: "false"` stays text); only `filterFn` gets the text of an `operationId` that is a number or a boolean, because it names no tool. `validate()` does not check `tags`, the scopes and `scheme`, so these rows hold with the default options too. `tags` written as text arrives in a filter as a list, so `op.tags?.includes("internal")` finds the tag `internal`, but not a part of `internal beta` or `internal-only`.

Two fields can still make a tool that asks for less than the document says. A `requestBody`, or its `content`, that is not an object makes a tool without a body input, with the default options too; an `INVALID_FIELD_TYPE` warning says so, in `validate()` as well. And with `validate: false`, the conversion of a Swagger 2.0 document ignores an entry of `parameters` it cannot read (`parameters: [5]`, `SWAGGER_INVALID_VALUE`), so the tool is made without it. `parameters` that are not a list make no tool in a Swagger 2.0 document either.

The document's own `security` is stricter: when it is not a list and the document defines security schemes, the operations that rely on it make no tools (`TOOL_GENERATION_FAILED`).

### Limits and escaping

A document is untrusted input, and a diagnostic quotes it, so each list and each quotation is bounded:

- **`MAX_DIAGNOSTICS` (1,000).** `getDiagnostics()` keeps at most 1,000 distinct findings, warnings in preference to infos: while there is room every finding is kept in the order found; once the list is full a new warning takes the place of the most recently recorded `info` (while there is one) and a new `info` is not recorded. The list then ends with one `DIAGNOSTICS_TRUNCATED` entry (no `path`), whose message counts the warnings and the infos that were not recorded, separately (`1200 warnings and 2 infos were not recorded`). A finding found again after it was dropped counts once. A `ValidationResult` caps `errors` and `warnings` at the first 1,000 each, ending with its own `DIAGNOSTICS_TRUNCATED` entry; `valid` still reflects every error. A repeated finding (the validator and the generator both reporting one) counts once.
- **Quoted document text.** A string from the document is cut (64 characters in most messages; a path key or method in a validation message, 1,024 and 64; an overlay's target, 256) and shown as JSON, with control characters, line and paragraph separators, bidirectional formatting characters and every other format or invisible character (a soft hyphen, a zero-width joiner, a tag character) written as `\uXXXX`, so no newline or terminal escape sequence reaches a log and what is shown is all there is. Characters a reader does not see are among them in ordinary text too: a soft hyphen, the joiners of some scripts and emoji families, the variation selector of an ideograph. Letters, combining marks, plain emoji, the flags of countries and keycaps stay as they are. The `ParseError` message for a failed validation quotes the first error at most 512 characters, escaped; `context.errors` keeps each error as the validator produced it. The message of every error the library throws has such characters written as `\uXXXX`; its `context` holds the text as it is, except for a reference that cannot be read: what its `context` quotes is escaped and cut like the message.
- **JSON Pointers.** `path` is built with each segment escaped as RFC 6901 says (`~` is `~0`, `/` is `~1`). A segment is also made safe to display: unsafe characters become `\uXXXX` and a segment over 256 characters is cut and ends with `...(truncated)`. A pointer holding a cut or `\u`-escaped segment is for display: it does not resolve to the value. An ordinary key gives a pointer that resolves.
- **Legacy paths.** The validator codes that predate OpenAPI 3.2 support (`INVALID_PATH_FORMAT`, `NO_OPERATIONS`, `NO_OPERATION_ID`, `NO_RESPONSES`, `MISSING_PATH_PARAMETER`, `MISSING_PARAMETER_NAME`, `MISSING_PARAMETER_IN`, `INVALID_PARAMETER_IN`, `PATH_PARAMETER_NOT_REQUIRED`, `MISSING_PARAMETER_SCHEMA`) keep their historical `path`: the path key with its slashes and `~` as written, cut past 1,024 characters (`LEGACY_PATH_KEY_MAX_LENGTH`) with `...` (`/paths//pets/get/operationId`), so code that matches on them keeps working. Only the characters no one sees are written otherwise, as in a message: a control, bidirectional or invisible character in a path key is `\uXXXX`, so every `path` is safe to print. Every newer code (`INVALID_PARAMETER_NAME` and the Swagger 2.0 body rules included), and every diagnostic the generator adds, uses a JSON Pointer (`/paths/~1pets/get`).

## Changes to existing output in this release

Most of what this release adds is output for constructs that earlier versions skipped, ignored or did not read. The changes below alter the tools, requests or reports generated from documents the library already accepted, so check them when you upgrade. Each example is the same document before and after.

### A parameter defined with `content`

A parameter with `content` instead of `schema` was a string input, serialized like a `schema` parameter. It is now the media type's schema, serialized in the media type, and its mapper entry says so. The same change applies in a path, a query, a header and a cookie, in every OpenAPI version.

```typescript
const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.1.0",
  info: { title: "Search", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/search": {
      get: {
        operationId: "search",
        parameters: [
          {
            name: "filter",
            in: "query",
            content: {
              "application/json": {
                schema: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
              },
            },
          },
        ],
        responses: { 200: { description: "ok" } },
      },
    },
  },
});
const [tool] = await generator.generateTools();
```

Before:

```typescript
tool.inputSchema.properties.filter;
// { type: 'string', 'x-parameter-location': 'query' }
tool.mapper[0];
// { inputKey: 'filter', type: 'query', key: 'filter', required: false }
buildHttpRequest(tool, { filter: '{"tag":"news"}' }).url; // the caller passed the JSON text
// 'https://api.example.com/search?filter=%7B%22tag%22%3A%22news%22%7D'
```

After:

```typescript
tool.inputSchema.properties.filter;
// { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'],
//   'x-parameter-location': 'query', 'x-parameter-content-type': 'application/json' }
tool.mapper[0];
// { inputKey: 'filter', type: 'query', key: 'filter', required: false,
//   serialization: { contentType: 'application/json' } }
buildHttpRequest(tool, { filter: { tag: "news" } }).url; // the caller passes the value
// 'https://api.example.com/search?filter=%7B%22tag%22%3A%22news%22%7D'
```

What to check:

- **Callers must pass the value, not its text.** A string given to an `application/json` parameter is a JSON string, so the old input is now quoted a second time: `buildHttpRequest(tool, { filter: '{"tag":"news"}' }).url` is `'https://api.example.com/search?filter=%22%7B%5C%22tag%5C%22%3A%5C%22news%5C%22%7D%22'`.
- **`style`, `explode` and `allowReserved` are gone from the mapper entry** (and `x-parameter-style` and `x-parameter-explode` from the input property), because OpenAPI says they do not apply to `content`. A document that gave them used to see them there.
- **A parameter with both `schema` and `content`** is still read as `schema`.
- **A media type with no schema** is an unconstrained input (`{}`) for a JSON media type, `{ type: 'object' }` for `application/x-www-form-urlencoded` and `{ type: 'string' }` for any other (before, always a string).
- **A `content` that cannot be read as OpenAPI defines it** now records an `INVALID_PARAMETER_CONTENT` warning (the document stays valid): several media types (one is used, [as for a request body](./parameter-conflicts.md#content-type-selection)), an empty or non-map `content` (ignored, the parameter stays a string), both `schema` and `content` (`schema` is used), a media type that is not an object, an unresolved `$ref` media type, and `itemSchema` inside the parameter's `content`.

See [Request Builder](./request-builder.md#parameters-defined-with-content) for the serialization of each media type in each location.

### An operation-level parameter overrides a path-level one

A parameter on the Path Item and one on the operation with the same `name` and `in` were both kept, as a conflict. Now the operation's replaces the path item's, as OpenAPI says, and a list that repeats a `name` and `in` uses the last one.

```typescript
const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.0.3",
  info: { title: "Orders", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/orders": {
      parameters: [
        { name: "limit", in: "query", description: "Path-level default", schema: { type: "integer", default: 20 } },
        { name: "X-Trace", in: "header", schema: { type: "string" } },
      ],
      get: {
        operationId: "listOrders",
        parameters: [
          {
            name: "limit",
            in: "query",
            required: true,
            description: "Operation-level",
            schema: { type: "integer", minimum: 1, maximum: 100 },
          },
        ],
        responses: { 200: { description: "ok" } },
      },
    },
  },
});
const [tool] = await generator.generateTools();
```

Before:

```typescript
Object.keys(tool.inputSchema.properties); // ['queryLimit', 'X-Trace']
tool.inputSchema.required; // ['queryLimit']
tool.mapper.map((m) => `${m.inputKey}:${m.type}:${m.key}:${m.required}`);
// ['queryLimit:query:limit:false', 'queryLimit:query:limit:true', 'X-Trace:header:X-Trace:false']
buildHttpRequest(tool, { queryLimit: 5 }).url; // 'https://api.example.com/orders?limit=5&limit=5'
```

After:

```typescript
Object.keys(tool.inputSchema.properties); // ['X-Trace', 'limit']
tool.inputSchema.required; // ['limit']
tool.mapper.map((m) => `${m.inputKey}:${m.type}:${m.key}:${m.required}`);
// ['X-Trace:header:X-Trace:false', 'limit:query:limit:true']
buildHttpRequest(tool, { limit: 5 }).url; // 'https://api.example.com/orders?limit=5'
```

What to check:

- **The input key changes** from `queryLimit` to `limit`, so callers that pass `queryLimit` must pass `limit`. A name in different locations is still renamed as before ([Parameter Conflicts](./parameter-conflicts.md)).
- **The order of input keys can change**: the path-level parameters that were not overridden come first, then the operation's.
- **Two parameters with one `name` and `in` in a single list** (an operation's or a path item's) were both kept and sent twice (`?q=3&q=3`); now the last is used, and each earlier one records a `DUPLICATE_PARAMETER` warning (the document stays valid). An override is silent.
- **Header names match in any case.** A path-level header `X-Trace` and an operation-level `x-trace` were two inputs, both sent (`{ 'X-Trace': 'a', 'x-trace': 'b' }`); now they are one parameter, and the operation's spelling is the input key and the header on the wire (`{ 'x-trace': '7' }`). Query and cookie names still compare exactly.
- **Lint reads the same parameters.** A path-level parameter without a description that an operation overrides with a described one was reported by `missing-parameter-description` (`limit, X-Trace`); it no longer is.

### A `null` property in a form body

A `null` property of an `application/x-www-form-urlencoded` request body was sent as the text `null`. It is left out now, as a form has no way to write null (an `undefined` property always was). The same serializer writes a form whole query and a form `content` parameter.

```typescript
// a form body with properties a and z
buildHttpRequest(tool, { a: "1", z: null }).body;
// before: 'a=1&z=null'
// after:  'a=1'
```

A JSON body keeps `null`, and a multipart part with a `null` value is still sent as the text `null`.

### Header and cookie values that cannot be sent

A header value with a character outside tab, space, visible ASCII and U+0080 to U+00FF was built and then failed inside the HTTP client. It is a `RequestBuildError` now, where the parameter is known. A cookie value above U+00FF was built too, and is percent-encoded now ([Cookies](./request-builder.md#cookies-and-style-cookie)):

```typescript
// a header parameter X-Note
buildHttpRequest(tool, { "X-Note": "€5" }).headers;
// before: { 'X-Note': '€5' }  (new Headers(...) then throws "...greater than 255")
// after:  RequestBuildError: Header 'X-Note' value contains U+20AC at index 0, which a header value
//         cannot hold (only tab, space, visible ASCII and U+0080 to U+00FF)
```

`style: cookie` and `content` cookies are new and held to RFC 6265 cookie-octets; a plain cookie the header can carry is sent as it always was. A lone surrogate is refused by every percent-encoder and form-encoder (before, `encodeURIComponent` threw a bare `URIError` and form bodies silently wrote U+FFFD). See [Header and cookie values](./request-builder.md#header-and-cookie-values).

### A name the input chooses may not be a credential or a sibling parameter

An exploded `form` object in the query used to let its properties name any query pair, including the one a credential uses:

```typescript
// an `apiKey` scheme `key` in the query (api_key) and an exploded `filter` object
buildHttpRequest(tool, { filter: { color: "blue", api_key: "ATTACKER" } }).url;
// before: 'https://api.example.com/items?color=blue&api_key=ATTACKER'
// after:  RequestBuildError: The input of query parameter 'filter' (input key 'filter') names the query
//         parameter 'api_key', which this tool reserves for the credential of security scheme 'key'
```

The caller of a tool chooses its input, so a name taken from it must not add or replace a credential (or override a sibling parameter). See [Names the input chooses](./request-builder.md#names-the-input-chooses).

### Input values are read as own properties

`buildHttpRequest` used to read `input[inputKey]` through the prototype chain, so `new Input()` with the value in a prototype getter, or `Object.create({ id: 'x' })`, worked. Such a value is now missing (`Required path parameter 'id' (input key 'id') is missing`). Pass an object that holds the values as own properties (any object parsed from JSON does). A parameter named like an `Object.prototype` member (`constructor`, `toString`) used to throw a `TypeError` while the query was composed; it works now.

### Encoding Objects are applied

The `encoding` map of a form media type was carried on the mapper (`serialization.encoding`) but ignored: a field was always written by its type, whatever its Encoding Object said. `buildHttpRequest` now applies `style`, `explode` and `allowReserved` in `application/x-www-form-urlencoded` bodies, form whole queries and form `content` parameters, and those, `contentType` and `headers` in `multipart/form-data` bodies. A tool whose media type has no `encoding` is unchanged; one that declares it changes. The same urlencoded body (`ids` an array, `metadata` an object, `next` a string, with `encoding: { ids: { style: "pipeDelimited" }, metadata: { style: "deepObject", explode: true }, next: { allowReserved: true } }`) and input `{ ids: [1, 2, 3], metadata: { plan: "pro" }, next: "/orders?page=2&x=1#top" }`:

```typescript
buildHttpRequest(tool, input).body;
// before: 'ids=1&ids=2&ids=3&metadata=%7B%22plan%22%3A%22pro%22%7D&next=%2Forders%3Fpage%3D2%26x%3D1%23top'
// after:  'ids=1%7C2%7C3&metadata%5Bplan%5D=pro&next=/orders?page%3D2%26x%3D1%23top'
```

A multipart body whose `meta` field has `contentType: "application/json"` and a header `X-Version` that its schema fixes to `2`, and whose `tags` array has `style: "pipeDelimited"` (see [Request Builder](./request-builder.md#multipart-parts)):

```typescript
request.body;
// before: FormData [['meta', '{"title":"Q3"}'], ['file', <Blob text/csv>], ['tags', '["a","b"]']], and no content-type header
// after:  a Blob the builder wrote (parts: meta with Content-Type: application/json and X-Version: 2, file, tags = 'a|b'),
//         and headers['content-type'] = 'multipart/form-data; boundary=mcp-from-openapi-<random>'
```

What to check:

- **Code that sends `request.body` with `fetch` needs no change** for a `Blob` or a `FormData`; code that assumed a multipart body is always a `FormData` (`body instanceof FormData`, `body.get(...)`) must also accept a `Blob`, and **must send `request.headers['content-type']` when it is set**, because it carries the boundary the builder chose. A multipart body without part headers is still a `FormData` with no `content-type`.
- **A document that declares an `encoding` now gets what it asked for.** If you sent `metadata` as JSON text because the library did, and the server expected that although the document says `deepObject`, the server was wrong about its own document: fix the document, or the server.
- **`contentType` is ignored for a field that also has `style`, `explode` or `allowReserved`**, as OpenAPI 3.2 says.
- **A field with an Encoding Object omits `null`** in a multipart body as in a form (without one, `null` is still the text `null` there).
- **New refusals** (`RequestBuildError`): an Encoding Object of the wrong shape, an array of objects under `deepObject`, an object under `text/plain`, a part header with an invalid name or value, and a name the input chooses that the tool reserves (an exploded `meta` object with a property `token` next to a `token` field).

The rules, each row of the table run, are in [Request Builder](./request-builder.md#encoding-objects).

### `allowReserved` and the query string

`allowReserved: true` on a query parameter left every RFC 3986 reserved character raw and read a percent-encoded triple as text, so an input value could add query pairs (`&`, `=`), cut the query short with a fragment (`#`) or send a `+` that a form reads as a space. It now leaves raw only `: / ? @ ! $ ' ( ) * , ;`, passes a valid percent-encoded triple (`%41`) through, and always encodes `& = + # [ ]`; a `%` that does not start a triple becomes `%25`. The table of what each destination does is in [Request Builder](./request-builder.md#allowreserved).

```typescript
// a query parameter `next` with allowReserved: true, and an `apiKey` scheme `key` in the query (api_key); input key: 'real'
buildHttpRequest(tool, { next: "x&api_key=attacker", key: "real" }).url;
// before: 'https://api.example.com/items?next=x&api_key=attacker&api_key=real'
// after:  'https://api.example.com/items?next=x%26api_key%3Dattacker&api_key=real'

// a query parameter `p` with allowReserved: true
buildHttpRequest(tool, { p: "a#b" }).url; // before: '...?p=a#b' (the rest of the query is lost)   after: '...?p=a%23b'
buildHttpRequest(tool, { p: "%41" }).url; // before: '...?p=%2541'                                   after: '...?p=%41'
buildHttpRequest(tool, { p: "a+b" }).url; // before: '...?p=a+b' (a form reads a space)             after: '...?p=a%2Bb'
buildHttpRequest(tool, { p: "[x]" }).url; // before: '...?p=[x]'                                    after: '...?p=%5Bx%5D'
```

What to check:

- **A value that relied on the raw characters** (`allowReserved: true` and an input such as `a&b=c`, meant as two pairs) is now one value. Pass separate parameters, or an array or object with the style that says what you mean.
- **`allowReserved` has no effect on a path parameter** (`?`, `#` and `%` are always encoded, `/` is refused or sent as `%2F`, see [below](#a-path-value-cannot-contain-a-slash)), a header, a cookie, a parameter defined with `content` or a non-form whole query.
- **A form field with `allowReserved` in its Encoding Object** follows the same rules, now that Encoding Objects are applied (above).

### A path value cannot contain a slash

`buildHttpRequest` sent a `/` in the value of a path parameter as `%2F` and a `\` as `%5C`. Both are now a `RequestBuildError`, whatever the parameter's style. For an API whose ids contain a slash, `allowPathSlashes` sends it as `%2F` again. See [Request Builder](./request-builder.md#path-values).

```typescript
// a path parameter `id`
buildHttpRequest(tool, { id: "group/project" }).url; // before: '.../projects/group%2Fproject'   after: RequestBuildError
buildHttpRequest(tool, { id: "group/project" }, { allowPathSlashes: true }).url; // '.../projects/group%2Fproject'
```

### A list in a multipart body is one part per item

A list in a `multipart/form-data` body whose field has no Encoding Object was sent as one part holding the JSON text of the list, and files in it were lost (`[{},{}]`). It is now one part per item, all with the name of the field, as OpenAPI says (3.0.4 and 3.1.1: "Array properties are handled by applying the same name to multiple parts", 3.2.0: "one encoded value per array item, each with the same `name`"). See [Request Builder](./request-builder.md#multipart-parts).

```typescript
// a multipart body with the fields `tags`, `files` and `addresses`, and no `encoding`
buildHttpRequest(tool, { tags: ["a", "b"] });
// before: tags = '["a","b"]'            after: tags = 'a', tags = 'b'
buildHttpRequest(tool, { files: [new File(["x"], "x.png", { type: "image/png" })] });
// before: files = '[{}]'                after: files = the file x.png (image/png)
buildHttpRequest(tool, { addresses: [{ city: "Paris" }] });
// before: addresses = '[{"city":"Paris"}]'   after: addresses = '{"city":"Paris"}' with Content-Type: application/json
```

What to check:

- **A server that accepts only the JSON text of the whole list** does not follow its own document. To send it as before, pass `JSON.stringify(list)` as the value: a string is one part. The document should say `type: string` for such a field.
- **An empty list has no part**; before, it was a part with the text `[]`.
- **A list with an object or a list in it makes the body a `Blob`** instead of a `FormData`, with its boundary in `request.headers['content-type']`, because `FormData` cannot write the `Content-Type` of such a part.

A field with an Encoding Object and a document converted from Swagger 2.0 (whose array fields always get an Encoding Object) are sent as before.

### An object in a multipart body is a JSON part

The part of an object in a `multipart/form-data` body whose field has no Encoding Object had no `Content-Type`, so a server read it as text. It now has `Content-Type: application/json`, the default OpenAPI gives an object (the Encoding Object's `contentType` table in 3.0.4, 3.1.1 and 3.2.0). The text of the part is the same.

```typescript
// a multipart body with the fields `meta` and `file`, and no `encoding`
buildHttpRequest(tool, { meta: { title: "Q3" }, file });
// before: a FormData, meta = '{"title":"Q3"}' without a Content-Type
// after:  a Blob the builder wrote, meta = '{"title":"Q3"}' with Content-Type: application/json,
//         and headers['content-type'] = 'multipart/form-data; boundary=mcp-from-openapi-<random>'
```

What to check: the body is a `Blob` instead of a `FormData`, as for every part with a `Content-Type`, so send `request.headers['content-type']`. For a server that takes only a text part, pass `JSON.stringify(meta)` as the value, and write `type: string` in the document.

### The brackets of a query name are percent-encoded

The name of a query pair is percent-encoded in full. The brackets of a `deepObject` parameter, and of a name the document writes with brackets, were sent raw; OpenAPI says they "MUST be percent-encoded to comply with RFC3986" (Appendix E.5 of 3.0.4 and 3.1.1, E.6 of 3.2.0), and some servers and proxies refuse a raw one. `allowReserved: true` is about values and does not change this. A form body always had them encoded.

```typescript
buildHttpRequest(tool, { filter: { status: "active" }, ids: [1, 2] }).url; // `ids` is named `ids[]` in the document
// before: 'https://api.example.com/items?filter[status]=active&ids[]=1&ids[]=2'
// after:  'https://api.example.com/items?filter%5Bstatus%5D=active&ids%5B%5D=1&ids%5B%5D=2'
```

What to check: a server decodes both to the same name, and `request.query` still has the decoded names. Tests, mocks, caches and request signatures that compare the URL as text need the encoded form.

### The comma that joins a list in a query is raw

A list in a query with `style: form` and `explode: false` is one value, joined with commas. The commas were percent-encoded with the rest of the value, so a server that splits before it decodes read one item, and nothing could tell them from a comma inside an item. They are now raw, as the style tables have them (`color=blue,black,brown`; OpenAPI 3.2.0 4.12.4: a delimiter "MUST NOT be percent-encoded"), and a comma inside an item is `%2C`. The same holds for an object (`o=a,1,b,2`), for `collectionFormat: csv` of a Swagger 2.0 query parameter, and for a list in a form-urlencoded whole query (`in: querystring`).

```typescript
buildHttpRequest(tool, { ids: ["a", "b"] }).url;
// before: 'https://api.example.com/items?ids=a%2Cb'
// after:  'https://api.example.com/items?ids=a,b'
buildHttpRequest(tool, { ids: ["a,b", "c"] }).url;
// before: 'https://api.example.com/items?ids=a%2Cb%2Cc'
// after:  'https://api.example.com/items?ids=a%2Cb,c'
```

With `allowReserved: true` the joining comma was raw already, and a comma inside an item now is `%2C`. `spaceDelimited` and `pipeDelimited` keep `%20` and `%7C`, because a space and a `|` are not allowed in a query. Paths, headers, cookies and bodies are sent as before.

What to check: a server that decodes the value and then splits it reads the same as before. Tests, mocks, caches and request signatures that compare the URL as text need the new form.

### 3.2 fields honoured in a document that declares 3.1

Generation follows features, not the declared version, apart from which operations exist. A document declaring 3.0 or 3.1 that uses a 3.2 field now gets it read:

```typescript
// a 3.1.0 document: a cookie parameter `color` with style: cookie (an array), a server with
// name: 'production', a 200 response with itemSchema on text/event-stream, a 204 with only a summary
buildHttpRequest(tool, { color: ["blue", "black"] }).headers.Cookie;
// before: 'color=blue,black'   after: 'color=blue; color=black'
tool.metadata.servers;
// before: [{ url: 'https://api.example.com' }]
// after:  [{ url: 'https://api.example.com', name: 'production' }]
tool.metadata.responseStream; // before: undefined
// after: { statusCode: 200, contentType: 'text/event-stream', itemSchema: { type: 'object', properties: { data: ... } } }
tool.outputSchema; // the 204 variant
// before: { type: 'null', 'x-status-code': 204 }
// after:  { type: 'null', description: 'Nothing to return', 'x-status-code': 204 }
```

The same holds for an `in: querystring` parameter, which used to skip its operation (`UNSUPPORTED_PARAMETER_LOCATION`) and now makes a whole-query tool, and for `dataValue` in an Example Object (preferred over `value` when `includeExamples` is on; an example with both used `value`).

### A request body without a schema is an input

A request body whose media type has no `schema` (`application/octet-stream: {}`, `image/png: {}`, `application/json: {}`), as OpenAPI allows, gave a tool without a body input, and its requests were sent without a body. It is one input now, `body`, required when the request body is: bytes for a binary type, any value for JSON, an object for a form, a string for text and XML.

```typescript
// POST /avatar with a required request body, content: { 'image/png': {} }
tool.inputSchema;
// before: { type: 'object', properties: {}, additionalProperties: false }
// after:  { type: 'object', properties: { body: { type: 'string', format: 'binary', 'x-parameter-location': 'body' } },
//           required: ['body'], additionalProperties: false }
buildHttpRequest(tool, { body: bytes }).body; // before: undefined   after: bytes
```

What to check:

- **The tool has a new input**, and a call without it fails when the document says the body is required. A parameter called `body` is renamed, with the default `conflictResolver`: `queryBody`, `bodyBody`.
- **A media type with a schema is used before one without.** An operation with `application/json: {}` and an `application/xml` with a schema had no body input; it has the inputs of the XML schema now.
- `GET` and `HEAD` operations are read as before: in the preferred media type of all, with no body input when that one has no schema. So is a body with only `itemSchema`. A Swagger 2.0 body always has a schema. See [Bodies without a schema](./parameter-conflicts.md#bodies-without-a-schema).

### JSON is chosen before XML however it is written

A request body that lists `application/xml` and a JSON media type with parameters (`application/json; charset=utf-8`) or a `+json` suffix (`application/vnd.api+json`) was read as XML, and an object went out as JSON text labelled `application/xml`. The JSON media type is used now, the first in the document when there are several. `application/json` comes before both, and form, multipart and plain text bodies are chosen as before.

```typescript
// a request body with `application/xml` and `application/vnd.api+json`, each with the schema of a pet
buildHttpRequest(tool, { name: "Rex" }).headers["content-type"];
// before: 'application/xml'   after: 'application/vnd.api+json'   (the body is '{"name":"Rex"}' in both)
```

What to check: when the two media types have different schemas, the tool's inputs are those of the JSON one now, also where the XML one was a string and its text was sent as it is. The same choice is made for a parameter whose `content` wrongly lists several media types. The body of a `GET` or `HEAD` operation is read as before.

### A relative `$ref` resolves against the document's location

A relative external `$ref` resolved against the process working directory, whatever the document was loaded from. It now resolves against the document's retrieval URI: the URL a `fromURL` document was finally read from, the file of a `fromFile` document, or `LoadOptions.documentUri`. A document with none of these (`fromJSON`, `fromYAML`) resolves against an absolute `$self` when it has one (3.2), and otherwise against the working directory as before.

```typescript
// /tmp/petstore/openapi.json holds { "$ref": "./schemas/pet.json" }: the file /tmp/petstore/schemas/pet.json.
// The process runs with / as its working directory.
const generator = await OpenAPIToolGenerator.fromFile("/tmp/petstore/openapi.json", {
  refResolution: { allowedProtocols: ["file"] },
});
const [tool] = await generator.generateTools();
```

Before:

```
ParseError: Failed to dereference OpenAPI document: Error opening file /schemas/pet.json: ENOENT: no such file or directory, open '/schemas/pet.json'
```

After:

```typescript
Object.keys(tool.outputSchema.properties); // ['id', 'name']
```

What to check:

- **A `fromFile` document used to read its references from the working directory.** That worked only when the process was started in the spec's own directory. If you relied on it for a spec whose references sit elsewhere, say where with `documentUri`: `documentUri: pathToFileURL(process.cwd() + "/").href` restores the old base.
- **A `fromURL` document whose relative references used to fail now fetches them from its own location**, through the same host, address and redirect checks (and without your `headers`). Before, `./schemas/pet.json` was looked up as a local file and refused (`Unable to resolve $ref pointer`). This is a widening: a load that used to fail now makes a request to the host the spec came from. An absolute `$ref` to that host was always fetched, so it reaches nothing new, but if you load specs you do not trust, restrict `allowedHosts` or use `secureDefaults: true`.
- **A 3.2 document with no retrieval URI and an absolute `http` or `https` `$self` fetches its relative references from the `$self`** under the default options (a `fromJSON` document, say). They used to resolve against the working directory and be refused as local files; with `file` allowed they were read from disk, and are now fetched instead. Every check still applies, and `$self` never moves the reads of a document that has a retrieval URI (see below).
- **Reading local files still needs `file` in `allowedProtocols`**, for `fromFile` as before.

### A `$ref` to the document's own URI is resolved locally, and held to a pointer that exists

A `$ref` that names the document's own URI (`https://specs.example.com/petstore/openapi.json#/components/schemas/Pet` in a document served from that URL, or its `$self`) was an external reference: with the default options the document was fetched a second time (without your `headers`) and the reference resolver followed the pointer in the copy, and under `secureDefaults` it stayed unresolved. It is now resolved from the document, like `#/components/schemas/Pet`.

```typescript
// a response schema is { "$ref": "https://specs.example.com/petstore/openapi.json#/components/schemas/Pet" }
const generator = await OpenAPIToolGenerator.fromJSON(spec, {
  documentUri: "https://specs.example.com/petstore/openapi.json",
  secureDefaults: true,
});
const [tool] = await generator.generateTools();
tool.outputSchema;
```

Before (`documentUri` did not exist, so the document had no location, and `secureDefaults` leaves an external reference as written):

```typescript
{ $ref: 'https://specs.example.com/petstore/openapi.json#/components/schemas/Pet', 'x-status-code': 200, description: 'ok', 'x-content-type': 'application/json' }
```

After:

```typescript
{ type: 'object', properties: { id: { type: 'integer' } }, 'x-status-code': 200, description: 'ok', 'x-content-type': 'application/json' }
```

A reference of this kind is also held to the rules below. Each row was run with `fromURL` against a local server, before this release and after, once with the default options and once with `secureDefaults: true`; `U` stands for the document's own URL.

| `$ref` | Before, default options | Before, `secureDefaults` | After (both) |
| --- | --- | --- | --- |
| `U#/components/schemas/Pet` | The document is fetched again; the schema resolves | Left as written | Resolves, no fetch |
| `U#/components/schemas/My%20Pet` (key `My Pet`) | Resolves (the fetched copy decodes the fragment) | Left as written | Resolves: the fragment is percent-decoded as a JSON Pointer |
| `U#/components/schemas/A~1B` (key `A/B`) | Resolves | Left as written | Resolves |
| `U`, `U#`, and `""` with a base | `U`, `U#`: the whole document, fetched again. `""`: left as written | Left as written | The whole document. `""` without a base is still left as written |
| `U#/components/schemas/Nope` (nothing there) | `ParseError`: `Missing $ref pointer "#/components/schemas/Nope". Token "Nope" does not exist.`, with no `rule` | Left as written, no error | `ParseError`, rule `missing-target`: `it names this document, but "#/components/schemas/Nope" points to nothing in it` |
| `U#/components/schemas/Alias/properties`, where `Alias` is `{ "$ref": "#/components/schemas/Pet" }` | Followed through `Alias` | Left as written | `ParseError`, rule `missing-target`: `its pointer goes through another $ref (at "#/components/schemas/Alias"), which is not followed` |
| `U#/components/schemas/Pet` with a `description` beside it | The sibling `description` is kept | Left as written | As for `#/...`: it counts from OpenAPI 3.1 on, and is dropped in 3.0 ([`$ref` beside other keywords](#ref-beside-other-keywords)) |
| `U#Pet` (a plain-name fragment) | `ParseError`: `Invalid $ref pointer "Pet"...` | Left as written | Same `ParseError` (rule `missing-target`); under `secureDefaults`, left as written |

A plain local reference (`#/components/schemas/Nope`) did not change: it still becomes `{}` without an error (now with a [warning](#a-ref-to-a-name-of-a-schema)). Only references that name the document by URI are checked. A missing target never turned into `{}` for these before: it was an error with the default options and left as written under `secureDefaults`; it is an error in both now.

What to check:

- **No second request.** With `fromURL` and the default options, a document that referred to its own URL used to cause a second `GET` of it; it causes none now.
- **A pointer through another `$ref` is refused.** It used to resolve when the document was fetched again. Point at the target of the alias instead.
- Which URIs count, and the limits, are in [SSRF Prevention](./ssrf-prevention.md#references-to-the-document-itself).

### `validate()` reads the references of the document, and reports what it cannot read

`generator.validate()` validated the loaded document as it was, without reading any reference. When the document holds a `$ref` that does not start with `#` (and `dereference` is on), it now dereferences first and validates the result, so it can read files and make network requests, with the same `refResolution` rules as generation. A reference it cannot read does not throw: it is the result.

```typescript
// a response schema is { "$ref": "https://schemas.example.com/pet.json" }
const generator = await OpenAPIToolGenerator.fromJSON(spec, {
  refResolution: { allowedHosts: ["trusted.example.org"] },
});
await generator.validate();
```

Before:

```typescript
{ valid: true } // the reference was never read
```

After:

```typescript
{
  valid: false,
  errors: [
    {
      message: 'Cannot read $ref "https://schemas.example.com/pet.json" resolved against "/" to "https://schemas.example.com/pet.json": its host "schemas.example.com" is not in refResolution.allowedHosts; add the host to refResolution.allowedHosts to read it',
      code: 'UNREADABLE_REFERENCE',
    },
  ],
}
```

(The process runs with `/` as its working directory, which is what a document with no location resolves against. `generateTools()` throws the `ParseError` with this text after `Failed to dereference OpenAPI document: `.) When the `$ref` is in the document itself and its place is known, the error has a `path`: the JSON Pointer of the `$ref`.

What to check:

- **Code that called `validate()` to check a document without side effects** (before accepting it, say) now reads whatever the document references. Call it only where generation would be acceptable, or load with `dereference: false`, which validates without reading.
- **It does not throw for an unreadable reference**, so a caller that used `try/catch` around `validate()` to catch a failure should read `result.errors` for `UNREADABLE_REFERENCE`. Two documents still throw the `ParseError` generation throws: one that cannot be copied at all (a YAML alias that makes it contain itself, with a reference to read), and one whose operations [share too much](./error-handling.md#parseerror).
- **The work is shared.** The dereference happens once per generator: `generateTools()` after `validate()` reuses it, the other way round too, and concurrent calls share one set of fetches. After a failure the next call tries again. `getDocument()` returns the dereferenced document after `validate()`, also for a document whose only external-looking references name its own URI (they are made local and read nothing). `validate()` still adds nothing to `getDiagnostics()`.

### `$self` and schemes named by URI are read

`$self` was ignored, and a Security Requirement key that was a URI dropped its whole requirement object. In a document declaring 3.2 or newer both are read now: `$self` as the document's identity, a URI key as the scheme of this document it names.

**`$self` never moves where references are read from.** The retrieval URI does, whenever there is one. OpenAPI 3.2 makes `$self` the base of relative references; the specification leaves open where an implementation retrieves a document from, so the identity follows the specification and the retrieval location is an implementation choice.

```typescript
// a 3.2 document; $self is "https://specs.example.com/v1/openapi.json"; a response schema is { "$ref": "./schemas/pet.json" }
// 1. a document with no retrieval URI
const generator = await OpenAPIToolGenerator.fromJSON(spec, {
  refResolution: { allowedHosts: ["trusted.example.org"] },
});
await generator.generateTools(); // the process runs with / as its working directory
```

Before (`$self` ignored: the reference was a local file, which is blocked):

```
ParseError: Failed to dereference OpenAPI document: Unable to resolve $ref pointer "/schemas/pet.json"
```

After (no retrieval URI, so the absolute `$self` is where the reads go: `https://specs.example.com/v1/schemas/pet.json`):

```
ParseError: Failed to dereference OpenAPI document: Cannot read $ref "./schemas/pet.json" at "#/paths/~1pets/get/responses/200/content/application~1json/schema"
  resolved against "https://specs.example.com/v1/openapi.json" to "https://specs.example.com/v1/schemas/pet.json":
  its host "specs.example.com" is not in refResolution.allowedHosts; add the host to refResolution.allowedHosts to read it
```

`allowedHosts` stops the example before any request; without it, the reference is fetched from that host (with a local server standing in for it, it is). This is a change in what a load fetches, noted above. With a retrieval URI the same document reads from where it was loaded:

```typescript
// 2. the same document with a documentUri of a mirror
await OpenAPIToolGenerator.fromJSON(spec, {
  documentUri: "https://mirror.example.net/petstore/openapi.json",
  refResolution: { allowedHosts: ["trusted.example.org"] },
}).then((generator) => generator.generateTools());
// ParseError: ... resolved against "https://mirror.example.net/petstore/openapi.json"
//   to "https://mirror.example.net/petstore/schemas/pet.json": its host "mirror.example.net" is not in ...

// 3. the same document read from /tmp/petstore32/openapi.json with fromFile, default options
// ParseError: ... resolved against "/tmp/petstore32/openapi.json" to "/tmp/petstore32/schemas/pet.json":
//   it is read as a local file, and refResolution.allowedProtocols ("http", "https") does not include "file"; ...
```

A mirror serves its own copies, and a file-loaded spec reads its sibling files whatever `$self` says: `specs.example.com` is not contacted in either case. (Before this release the second and third cases failed the same way as the first, `Unable to resolve $ref pointer`, because relative references resolved against the working directory.) See [The `$self` Field](./ssrf-prevention.md#the-self-field).

A security scheme named by URI:

```typescript
// a 3.2 document with components.securitySchemes.ApiKey and, on an operation,
//   security: [{ "#/components/securitySchemes/ApiKey": [] }]
const generator = await OpenAPIToolGenerator.fromJSON(spec);
const tools = await generator.generateTools();
```

Before:

```typescript
tools.length; // 0
generator.getDiagnostics().map((d) => d.code); // ['UNRESOLVED_SECURITY_SCHEME', 'UNSATISFIABLE_SECURITY']
```

After:

```typescript
tools.length; // 1
tools[0].metadata.security; // [{ scheme: 'ApiKey', type: 'apiKey', scopes: [], name: 'X-Key', in: 'header' }]
generator.getDiagnostics(); // []
```

A 3.0 or 3.1 document that has a `$self` field now records `FEATURE_NEWER_THAN_DECLARED_VERSION` for it (a warning; the field is ignored, as before).

### The error for a `$ref` that cannot be read

A reference that the allow-list or the host checks refused failed with the reference resolver's generic message, and the `ParseError` kept the raw error in `context.originalError`. It now names the reference, the base, the rule and what would allow it, and `ParseError.context` carries `rule`, `reference`, `base`, `resolved` and, when known, `path`, each bounded and escaped; the raw error is not kept. A fetch that failed changed too:

```
// fromJSON documents, the process runs with / as its working directory
// a response schema is { "$ref": "https://schemas.example.com/pet.json" }, allowedHosts: ["trusted.example.org"]
// before: ParseError: Failed to dereference OpenAPI document: Unable to resolve $ref pointer "https://schemas.example.com/pet.json"
//         context: { originalError }
// after:  ParseError: Failed to dereference OpenAPI document: Cannot read $ref "https://schemas.example.com/pet.json"
//           resolved against "/" to "https://schemas.example.com/pet.json":
//           its host "schemas.example.com" is not in refResolution.allowedHosts; add the host to refResolution.allowedHosts to read it
//         context: { rule: 'host-not-allowed', reference, base: '/', resolved }

// a reference to a server that answers 404
// before: ParseError: Failed to dereference OpenAPI document: Failed to resolve external $ref "http://127.0.0.1:<port>/missing.json": 404 Not Found
// after:  ParseError: Failed to dereference OpenAPI document: Cannot read $ref "http://127.0.0.1:<port>/missing.json"
//           resolved against "/" to "http://127.0.0.1:<port>/missing.json": the server answered 404 "Not Found"
```

Every other failure of a dereference has a `rule` now (`invalid-document` for a file that is not JSON or YAML, `missing-target` for a pointer that leads nowhere, `unreadable` for the rest), except a document that cannot be copied at all (a YAML alias that makes it contain itself), which keeps only `originalError`. When several references cannot be read the first in document order is the one reported. Code that matched on the old message text should read `error.context.rule` instead. See [When a Reference Cannot Be Read](./ssrf-prevention.md#when-a-reference-cannot-be-read).

### Swagger 2.0 is accepted

A Swagger 2.0 document used to be rejected; it is converted and generated now.

```typescript
// { swagger: '2.0', info: ..., host: 'api.example.com', schemes: ['https'],
//   paths: { '/pets': { get: { operationId: 'listPets', responses: { 200: { description: 'ok' } } } } } }
const generator = await OpenAPIToolGenerator.fromJSON(spec);
generator.getSpecVersion();
await generator.generateTools();
await generator.validate();
```

Before:

```typescript
// { status: 'swagger-2.0', field: 'swagger', declared: '2.0', major: 2, minor: 0, diagnostics: [] }
// getDiagnostics(): [INVALID_OPENAPI_VERSION (warning)]
// generateTools() threw ParseError:
//   'Invalid OpenAPI document: Swagger 2.0 documents are not supported. Expected OpenAPI 3.0.x, 3.1.x or 3.2.x
//    (a later 3.x is read with the 3.2 rules)'   (context.errors[0].code 'INVALID_OPENAPI_VERSION', path '/swagger')
// validate(): { valid: false, errors: [INVALID_OPENAPI_VERSION], warnings: [NO_SERVERS] }
// with validate: false: one tool, read as if it were OpenAPI 3, and INVALID_OPENAPI_VERSION in getDiagnostics()
```

After:

```typescript
// { status: 'supported', field: 'swagger', declared: '2.0', major: 2, minor: 0, family: '2.0', diagnostics: [] }
// getDiagnostics(): []
// generateTools(): [listPets]
// validate(): { valid: true }
```

What to check:

- **`SpecVersionStatus` has no `'swagger-2.0'` member any more** (a Swagger 2.0 document is `'supported'`, with `field: 'swagger'` and `family: '2.0'`), and `SpecFamily` gains `'2.0'`. A `switch` on `status` that handled `'swagger-2.0'`, or code that read `family` as one of `'3.0' | '3.1' | '3.2'`, needs updating. Swagger `"1.2"` and `"2.1"` stay `'unsupported'`.
- **`SUPPORTED_SPEC_VERSIONS` is `['2.0', '3.0.x', '3.1.x', '3.2.x']`**, and the version errors say `Expected Swagger 2.0 or OpenAPI 3.0.x, 3.1.x or 3.2.x`.
- **Code that relied on the rejection** (to refuse a 2.0 document before using it) now gets tools. Test `generator.getSpecVersion().family === '2.0'` to treat it apart.
- **`resolveOperationLayout` for a 2.0 document** reads the seven 2.0 methods (no `trace`); a document with a version that cannot be processed still gets the eight classic methods.

### Boolean schemas are read as what they say

OpenAPI 3.1 and 3.2 allow a schema to be `true` (any value) or `false` (no value) wherever a schema goes. `true` always became `{}`; `false` became `{}` too, which accepts everything. It now becomes `{ not: {} }`, in every position, and a media type whose `schema` is `false` counts as having one. What generation does:

| The document has | Before | After |
| --- | --- | --- |
| A request body with `schema: true` | No body input: the body was ignored | An input `body`, `{}`, the whole body (`wholeBody: true`) |
| A request body with `schema: false` (`required: true`) | No body input | A required input `body`, `{ not: {} }`: no call can satisfy it, as the document says |
| A parameter with `schema: false` | With validation on, `ParseError`: `Parameter 'q' missing schema or content` | An input `q` with `{ not: {} }` |
| A response with `schema: false` | No `outputSchema` | An `outputSchema` of `{ not: {}, 'x-status-code': 200, description: 'ok', 'x-content-type': 'application/json' }` |
| An object schema with a property `false` | `{}` | `{ not: {} }` |
| A parameter or response with `schema: true` | `{}` | `{}`, unchanged |

`toJsonSchema(false)` is `{ not: {} }` as well, and so is a `false` that is a member of `properties`, `prefixItems`, `allOf`, `anyOf` or `oneOf`, `patternProperties`, `dependentSchemas`, `$defs` or `definitions` (a `true` there is `{}`). `items: true` and `not: true` are `{}`. Where JSON Schema 2020-12 allows a boolean as the keyword's own value, the boolean is kept as written, because it is valid there: `additionalProperties`, `items: false`, `not: false`, `contains`, `propertyNames`, `if`/`then`/`else`, `contentSchema` and `unevaluated*`. Converting a `false` schema costs two nodes of the `maxSchemaNodes` budget (the schema and its `not` keyword), like any schema with one keyword.

A schema that accepts no value is visible in two more places:

- **Type signatures** (`emitTypeSignatures`) write `{ not: {} }` as `never` (`q: never;` for a required `false` parameter, `n?: never;` for a property), see [Type Signatures](./type-signatures.md).
- **`REQUIRED_INPUT_ACCEPTS_NOTHING`**: a required input of a tool (a parameter, a body property, a whole body) whose schema accepts no value means no call of the tool can succeed. The tool is still made, and the operation gets one warning per such input (`POST /a: the required input "q" accepts no value (its schema is false, or { not: {} }), so no call of the tool can succeed; the tool is still made`).

Client targets treat the "never" schema `{ not: {} }` (which is also how OpenAPI 3.0 writes it) so that no target breaks on it:

| Target | What it does with `{ not: {} }` |
| --- | --- |
| `strict`, `claude` | Nothing: it stays as written |
| `openai` | An **optional** property no value satisfies cannot be made required-and-nullable. In a closed object (`additionalProperties: false`, no `patternProperties`) it is left out, which forbids it just the same; in an open one it stays optional. A required one stays required (the object can never be sent, as written) |
| `gemini` | A `oneOf`/`anyOf` member that accepts nothing is not counted as an omitted alternative: the first member that accepts a value is kept, and the note lists the others. When no member accepts a value, the first is kept |

A nullable schema whose other member accepts nothing (`anyOf: [false, { type: 'null' }]`, which is `anyOf: [{ not: {} }, { type: 'null' }]` in the tool, or a 3.0 schema written `{ not: {}, nullable: true }`) is no longer unwrapped to that member: unwrapping gave `{ not: {}, description: 'May be null.' }`, which rejects `null` too, although `null` is the only value the union accepts. (The 3.0 form is the library's reading: it applies `nullable` to a schema without `type` as well, where OpenAPI 3.0.3 says `nullable` only takes effect next to `type`, so that document strictly allows no value.) `gemini` now gives `{ type: 'null' }` (the first member that accepts a value), and the root collapse of `strict`, `claude` and `openai` gives the `x-variants` node (`{ description: 'Accepts one of 2 variants: variant 1; type null.', 'x-variants': [{ not: {} }, { type: 'null' }] }`); below the root these three leave the union as written. A wrapper around a schema that accepts values still unwraps.

See [Client Targets](./client-targets.md#schemas-that-accept-no-value).

### Response status ranges (`1XX` to `5XX`)

A response key `2XX` (any case: `2xx`) is a range of the OpenAPI Specification, not the status code 2. It used to be read as `parseInt('2XX')`, so `x-status-code` was `2` and `metadata.responseStatusCodes` held `[2]`. A range key now keeps its name: `x-status-code` is the string `'2XX'` (upper-cased), `metadata.responseStatusRanges` lists it, and `metadata.responseStatusCodes` holds only numbers (an explicit code, and `0` for `default`).

The preferred response (`includeAllResponses: false`, and the streamed response) is the first rule that finds a candidate (`GenerateOptions.preferredStatusCodes`):

1. an explicit status code in `preferredStatusCodes`, in its order;
2. any explicit 2xx code;
3. a range key covering a code in `preferredStatusCodes`, in its order, else the `2XX` range;
4. any explicit 3xx code, else the `3XX` range;
5. the first response with a schema (`default` only when nothing else has one).

An explicit code beats a range of its own class where the rules say so: always for 2xx (rule 2 precedes every range rule) and for a code listed in `preferredStatusCodes` (rule 1), for 3xx only while no range covers a code of `preferredStatusCodes` (rule 3 precedes rule 4), and not for the other classes: `{ 299, 2XX }` gives 299 although `2XX` covers the preferred 200, but `{ 499, 4XX }` with `preferredStatusCodes: [404]` gives `4XX` (rule 3 finds the range covering 404; with the default list the answer is 499, by rule 5). A range is the answer for the codes the document does not list. Cases, with `includeAllResponses: false` and the default `preferredStatusCodes` unless stated (`x-status-code` of the chosen response):

| Response keys | Before | After |
| --- | --- | --- |
| `200`, `2XX` | `200` (`responseStatusCodes`: `[200, 2]`) | `200` (`responseStatusCodes`: `[200]`, `responseStatusRanges`: `['2XX']`) |
| `299`, `2XX` | `299` | `299` |
| `4XX`, `404` | `404` | `404` |
| `2XX`, `404` | `404` (`2XX` was code 2, no preferred code matched) | `'2XX'` |
| `2XX` | `2` | `'2XX'` |
| `4XX`, `5XX` | `4` | `'4XX'` |
| `3XX`, `2XX` | `3` | `'2XX'` |
| `2xx`, `5xx` | `2` | `'2XX'` |
| `2XX`, `4XX`, with `preferredStatusCodes: [404, 200]` | `2` | `'4XX'` |
| `2XX`, `3XX`, `299`, with `preferredStatusCodes: [201]` | `299` | `299` |

With the default `includeAllResponses: true` every response is an `anyOf` variant, each with its own `x-status-code`: `[200, '2XX']` for the first row (JavaScript lists integer keys first, so explicit codes come before ranges). A streamed response (OpenAPI 3.2 `itemSchema`) is chosen the same way: for `{ '2XX': <stream> }` `metadata.responseStream.statusCode` was `2` and is `'2XX'`, and for `{ 404, '2XX' }`, both streaming, it was `404` and is `'2XX'`.

What to check:

- **`x-status-code` can be a string**, `ResponseStreamInfo.statusCode` is `number | ResponseStatusRange` (the exported type `ResponseStatusRange` is `'1XX' | '2XX' | '3XX' | '4XX' | '5XX'`), and a `typeof` or arithmetic on it needs a branch. The type signature of a tool prints it as written (`/** status 4XX (application/json) */`).
- **`metadata.responseStatusCodes` no longer holds `2`, `4` and so on** for range keys; read `metadata.responseStatusRanges`.
- **The tool a range key selects can change** for `includeAllResponses: false` and for streams, as the table shows.

### A success response without a schema accepts any value

A success response (a `2xx` code or `2XX`) whose media type has no `schema`, such as `application/json: {}` or `image/png: {}`, was left out of the output schema. Beside an error response with a schema, the output schema then described only the error, and a client that checks structured content refused the right answer. It is now a variant that accepts any value.

```typescript
// 200: { application/json: {} } and 404 with a schema { type: 'object', properties: { error } }
tool.outputSchema;
// before: { type: 'object', properties: { error }, 'x-status-code': 404, ... }
// after:  { anyOf: [{ 'x-status-code': 200, ... }, { type: 'object', properties: { error }, 'x-status-code': 404, ... }], ... }
tool.metadata.responseStatusCodes; // before: [404]   after: [200, 404]
```

What to check:

- **A tool that had the schema of another response as its `outputSchema`** (an error's, `null`, that of a `201`) has an `anyOf` now, or none: with `includeAllResponses: false`, when the success response without a schema is the preferred one, and when the schema was that of `default`.
- **A tool made from an Arazzo workflow** changes the same way: an output read from the body of such a step (`$response.body#/id`) had the type the error's schema gave it, and is unconstrained now.
- **A tool without an `outputSchema`** still has none, an error response without a schema is still left out, and a media type with only `itemSchema` is still a stream (`metadata.responseStream`).

### Swagger constructs honoured in OpenAPI 3 documents

`x-nullable`, `type: file` and a string `discriminator` are read by `toJsonSchema` in every version (see [Swagger constructs in any document](#swagger-constructs-in-any-document)). A 3.0 or 3.1 document that carries them (a converter's output often does) used to keep them verbatim, which is not valid JSON Schema:

```typescript
// a 3.0.3 or 3.1.0 document; a request body schema with
//   name: { type: 'string', 'x-nullable': true }, avatar: { type: 'file' }
// and a response schema with discriminator: 'kind'
```

Before:

```typescript
tool.inputSchema.properties.name; // { type: 'string', 'x-nullable': true, 'x-parameter-location': 'body' }
tool.inputSchema.properties.avatar; // { type: 'file', 'x-parameter-location': 'body' }
tool.mapper.find((m) => m.inputKey === 'avatar').serialization; // { contentType: 'application/json' }
tool.outputSchema.discriminator; // 'kind'
```

After:

```typescript
tool.inputSchema.properties.name; // { type: ['string', 'null'], 'x-parameter-location': 'body' }
tool.inputSchema.properties.avatar; // { type: 'string', format: 'binary', 'x-parameter-location': 'body' }
tool.mapper.find((m) => m.inputKey === 'avatar').serialization; // { contentType: 'application/json', binary: true }
tool.outputSchema.discriminator; // { propertyName: 'kind' }
```

An `x-nullable` next to a `nullable` of its own is not read (the `nullable` decides), and `x-nullable` with a value that is not a boolean is left as written.

### `fromJSON` throws a `ParseError` for input it cannot copy

`fromJSON(json)` copies the object as JSON. Input that cannot be copied used to throw whatever `JSON.stringify` threw (a `TypeError`, a `RangeError`); it is a `ParseError` now, so the error handling of every other load failure covers it:

```typescript
const cyclic: Record<string, unknown> = { openapi: "3.0.3", info: { title: "t", version: "1" }, paths: {} };
cyclic.self = cyclic;
await OpenAPIToolGenerator.fromJSON(cyclic);
```

Before: `TypeError: Converting circular structure to JSON ...`. After: `ParseError: Failed to read the JSON document: Converting circular structure to JSON\u000a    --> starting at object with constructor 'Object' ...` (the message is cut and escaped; `context.originalError` holds the original). The same for a `BigInt` (`Do not know how to serialize a BigInt`) and for nesting too deep for `JSON.stringify`: `RangeError: Maximum call stack size exceeded` before, `ParseError: Failed to read the JSON document: it is nested too deeply to copy (maximum call stack size exceeded)` after.

### A parameter `name` that is not a string

A parameter whose `name` was a number, a boolean, an array or an object passed validation (only a missing or empty name was an error) and became an input key of that value: the tool was generated with `mapper[0].inputKey === 5`, and `buildHttpRequest` then refused it (`Mapper entry 0 must have a string key and inputKey`). What happens now depends on the value, in every version:

| `name` | `validate: true` (the default) | `validate: false` |
| --- | --- | --- |
| A number or a boolean (`5`, `true`: YAML reads an unquoted `2024` or `true` so) | Read as its text (`"5"`), with a `PARAMETER_NAME_NOT_STRING` warning; the tool is made and sent as `?5=x` | The same |
| An array or an object | `ParseError`: `Invalid OpenAPI document: Parameter name must be a string, found an array` (`context.errors[0]`: `{ code: 'INVALID_PARAMETER_NAME', path: '/paths/~1p/get/parameters/1/name' }`) | The operation makes no tool, with an `INVALID_PARAMETER_NAME` warning |
| Absent, `null` or `''` | `ParseError`: `Parameter missing name` (`MISSING_PARAMETER_NAME`, as before) | The operation makes no tool, with an `INVALID_PARAMETER_NAME` warning |

```typescript
// parameters: [{ name: 5, in: 'query', schema: { type: 'string' } }]
const [tool] = await generator.generateTools();
tool.mapper[0]; // { inputKey: '5', type: 'query', key: '5', required: false }
buildHttpRequest(tool, { "5": "x" }).url; // 'https://api.example.com/p?5=x'
generator.getDiagnostics().map((d) => d.code); // ['PARAMETER_NAME_NOT_STRING']
```

### Arazzo `operationPath` fragments are percent-decoded

The fragment of an `operationPath` is a JSON Pointer, written percent-encoded in a URI reference (RFC 6901 section 6). It was split and unescaped without decoding, so an encoded character found nothing; it is decoded first now (a `%` that does not start a valid escape stays as written):

| `operationPath` fragment | Before | After |
| --- | --- | --- |
| `#/paths/~1pets~1%7BpetId%7D/get` | `ArazzoError`: `Failed to resolve GET /pets/%7BpetId%7D ...: Operation not found` | `get /pets/{petId}` |
| `#/paths/~1pets~1{petId}/additionalOperations/%4CINK` | `ArazzoError`: `Operation not found: %4CINK /pets/{petId}` | `LINK /pets/{petId}` |
| `#/paths/~1pets~1{petId}/get` | `get /pets/{petId}` | unchanged |

### `buildHttpRequest` wraps every JSON preflight failure

A `content` parameter serialized as JSON checks its value first (a cycle, nesting past 1,000 levels, a BigInt). A value that throws while it is read (a getter, a proxy) escaped that check as the raw error; it is a `RequestBuildError` now, like the others:

```typescript
buildHttpRequest(tool, { filter: { get a() { throw new Error("boom"); } } });
```

Before: `Error: boom`. After: `RequestBuildError: query parameter 'filter' cannot be serialized as JSON: boom`.

### Credentials are redacted in `$self` and `$ref` messages

A message that quotes `$self`, `LoadOptions.documentUri`, or the `reference` and `resolved` URL of a `$ref` that cannot be read (the `ParseError` message and its `context`), showed any user information the text held. It is replaced by `***` now, by the rule a URL parser uses to find user information:

- tabs and line breaks are removed first, and leading control characters and spaces skipped, as a URL parser does (`https:/<TAB>/user:secret@host` is `https://user:secret@host`);
- after a special scheme (`http`, `https`, `ws`, `wss`, `ftp`, `file`, in any letter case) and any slashes or backslashes, **with or without `//`** (`https:user:secret@host/x` is a URL with a user), after another scheme followed by `//`, or after a leading `//`, everything in the authority up to its last `@` is replaced;
- a path segment that starts with a special scheme and holds an `@` before the next `/`, `\`, `?` or `#` is treated the same way, because a reference such as `https:user:secret@host/x` that is read as a local path becomes `/srv/https:user:secret@host/x`, and the `resolved` text that names that path is redacted too.

The errors of `fromURL` (`LoadError` and `SsrfError`, their message and `context.url`) show the URL by the same rule, and `?...` for its query. So does the error of a bad `LoadOptions.documentUri`. Everything before the last `@` is replaced in a URL that cannot be read, in one without a scheme (`user:secret@host/x`), and in one that has a port and an `@` in its path (`https://user:12/secret@host/x`, but also `http://localhost:4873/pkg@2/x.json`): there it can be a part of a password.

Text a URL parser does not read as user information is left exactly as written, because it is not a credential and the message should name the file: a relative path such as `pet@v2.yaml` or `@scope/pet.yaml`, a name with a scheme-like prefix that is not special (`a:b@c.yaml`), and an opaque URI (`mailto:a@b`). A user name that is part of an ordinary directory name (`./dir/user:secret@x/pet.json`) is also left alone.

```typescript
// $self: 'https://user:secret@example.com/x.json#frag' (3.2), and a response schema $ref: 'https://user:secret@schemas.example.com/pet.json'
// before: INVALID_SELF ... found "https://user:secret@example.com/x.json#frag"
//         Cannot read $ref "https://user:secret@schemas.example.com/pet.json" ... resolved against ... to "https://user:secret@schemas.example.com/pet.json"
// after:  INVALID_SELF ... found "https://***@example.com/x.json#frag"
//         Cannot read $ref "https://***@schemas.example.com/pet.json" ... to "https://***@schemas.example.com/pet.json"
```

### A `$ref` to the document's own URI under a schema with its own `$id`

A reference that names the document by an absolute URI (`https://specs.example.com/petstore/openapi.json#/components/schemas/Pet`) inside a Schema Object with its own `$id` was never rewritten to a local reference, because the `$id` could change what a relative one means. An absolute reference means the same under any base, so it is rewritten now; a relative reference under an `$id` still is not.

```typescript
// documentUri: 'https://specs.example.com/petstore/openapi.json', secureDefaults: true; a response schema with
// $id: 'https://example.com/schemas/list' and properties.pet = { $ref: '<documentUri>#/components/schemas/Pet' }
tool.outputSchema.properties.pet;
// before: { $ref: 'https://specs.example.com/petstore/openapi.json#/components/schemas/Pet' }
// after:  { type: 'object', properties: { id: { type: 'integer' } } }
```

The one exception is a document that declares 3.1 (or names a JSON Schema dialect or an `$id` of its own) and also references another document: the reference resolver then reads `#` references against the nearest `$id`, so the absolute reference is left as written for it to read.

### A schema over `maxSchemaNodes` is cut shallower instead of failing the tool

A schema that exceeded the node budget at `maxSchemaDepth` failed its tool with a `SchemaError` (`Lower maxSchemaDepth or raise maxSchemaNodes`), and `generateTools()` left the tool out. That schema is now built again at the deepest depth that fits, and the operation gets a `SCHEMA_DEPTH_REDUCED` warning; only the schema over the budget is cut shallower, the tool's other schemas keep `maxSchemaDepth`. A tool fails only when not even depth 1 fits, with a new message (`The output schema of GET /item exceeds the node budget of 20 (maxSchemaNodes) even cut at depth 1 (maxSchemaDepth 10 was tried first): ... Raise maxSchemaNodes.`).

```typescript
// GET /item returns S0, whose five properties all reference S1, and so on: 5^10 nodes at depth 10
const tools = await generator.generateTools();
```

Before: no `getItem` tool, and `console.warn('Failed to generate tool for GET /item:', 'Schema exceeds the node budget of 100000 (maxSchemaNodes) after depth truncation: ...')` (the default budget was 100000).

After:

```typescript
tools.map((t) => t.name); // ['getItem', ...]
generator.getDiagnostics()[0].message;
// 'GET /item: its output schema exceeds the node budget of 25000 (maxSchemaNodes) at maxSchemaDepth 10, so it is cut at depth 5; raise maxSchemaNodes to keep more of it'
```

### The default `maxSchemaNodes` is 25,000 (it was 100,000)

A schema over the budget used to cost its tool, so the default was set high enough to only stop schemas no client could use. It now costs depth, so the default is set to cut only the outliers: the largest tools of the pinned GitHub and Discord descriptions need 22,232 and 19,225 nodes and stay whole, as does every tool of the 35 public descriptions in the maintainers' survey corpus (`scripts/spec-corpus/`) that load, except Microsoft Graph (811 tools), Stripe (171) and Datadog (2), whose largest tools go from 20 MB, 3 MB and 1.5 MB to 5 MB, 0.9 MB and 1.1 MB. The extension meta, the values a tool copies from the spec and a client target's inlining share the budget and still fail the tool past it: none of those descriptions comes near. `maxSchemaNodes: 100000` gives the earlier tools back (with the shallower cut).

### A `$ref` inside a schema's `x-` extension is kept as written

Dereferencing resolves every `$ref`, including one inside a specification extension, where OpenAPI defines no Reference Object. A tool's schema then carried the resolved value: for Stripe's `x-expansionResources`, the whole graph of the schemas an expandable field expands to: 110 of its 606 operations failed whatever `maxSchemaDepth`, and 212 more failed at the default depth. In a tool's input, output and stream item schemas, an extension now holds each `$ref` as the dereferencer read it (relative to the file it was written in, a reference to the document's own URI in its local form, without keywords next to it; see [maxSchemaNodes](./configuration.md#maxschemanodes)). Nothing else changes: the schemas are dereferenced, a `$ref` in a `default` or an example is still resolved, `getDocument()` returns the dereferenced document, and the `x-mcp` / `x-frontmcp` meta of an operation is still resolved.

```typescript
// components.schemas.charge.properties.customer:
//   { anyOf: [...], 'x-expansionResources': { oneOf: [{ $ref: '#/components/schemas/customer' }] } }
const tool = await generator.generateTool('/v1/charges/{charge}', 'get');
```

Before: a `SchemaError` (`Schema exceeds the node budget of 100000 (maxSchemaNodes) after depth truncation`), whatever `maxSchemaDepth`.

After:

```typescript
tool.outputSchema.properties.customer.anyOf[0]['x-expansionResources'];
// { oneOf: [{ $ref: '#/components/schemas/customer' }, { $ref: '#/components/schemas/deleted_customer' }] }
```

### `$ref` beside other keywords

In a document declaring OpenAPI 3.1 or later, a Schema Object is JSON Schema 2020-12, where a `$ref` applies together with the keywords beside it. Dereferencing replaces the whole object with the target, so the library first moves the `$ref` into `allOf` (`{ $ref, maxLength: 5 }` becomes `{ allOf: [{ $ref }], maxLength: 5 }`), which means the same:

| Schema in a 3.1 document | Before | Now |
| --- | --- | --- |
| `{ $ref: '#/components/schemas/Code', maxLength: 5 }` | `{ type: 'string' }`: `maxLength` dropped | `{ allOf: [{ type: 'string' }], maxLength: 5 }` |
| `{ $ref: '#/components/schemas/Pet', required: ['name'] }` as a body | Flattened, nothing required | Flattened, `name` required |
| `{ $ref: '#/components/schemas/Code', readOnly: true }` as a property | An input | Left out of the input, as `readOnly` says |
| `{ $ref: '#/components/schemas/Code', description: 'A code' }` | The target | The target, with this `description` in place of its own |

A `title` or `description` beside a `$ref` says what the value is in that place, so it takes the place of the target's there and nowhere else. The one nearest to the place counts when a `$ref` leads to another. So one `Address` can be "Where the order goes" and "Who pays" in the same tool. A `$comment` and `x-` fields beside a `$ref` are dropped, and so is a text beside a `$ref` to a schema that is only `true` or `false`. A text also counts only where it says something about the value: beside a `$ref` that stands for a map by names (`properties: { $ref: '#/...', description: 'The fields' }`) or in an example, it would be one more entry, and is dropped.

Beside a reference that is not a schema (to a parameter, a request body, a response), OpenAPI 3.1 allows a `summary` and a `description`. They count in the same way, and anything else there is dropped. A `$ref` inside data (`example`, `examples`, `default`, `enum`, `const`, an `x-` value) is not moved into `allOf`. In OpenAPI 3.0 and Swagger 2.0, keywords beside a `$ref` are ignored, as those versions say: put the `$ref` in an `allOf` to describe it.

### A cut or a cycle never makes a schema refuse what the document accepts

A schema cut at `maxSchemaDepth`, and a cycle the conversion cuts with `{}`, accept more than the document's schema. Above such a subschema, a keyword that would turn that into refusing more is changed:

| Above a cut or cycle | Now |
| --- | --- |
| `not` | Left out (it would refuse more) |
| `if` | Left out with its `then` and `else` (it would select more) |
| `oneOf` | Read as `anyOf`: a value can now match two members (beside an `anyOf`, it is left out) |
| `contains` | Its `maxContains` is left out |
| `allOf`, `anyOf`, `oneOf`, `if`, `then`, `else`, `dependentSchemas`, `dependencies` | `unevaluatedProperties` and `unevaluatedItems` beside them are left out |

A cut that removes only `$defs` or `definitions` changes nothing above it. `SchemaBuilder.truncateDepth` applies the same rule on its own.

### An open object body is kept whole

A request body (or `allOf` member) whose `additionalProperties` or `unevaluatedProperties` is anything but `false` accepts properties it does not name, which a flattened input could not send. Such a body is now one `body` input (`wholeBody: true`), as is a body whose properties are all `readOnly`. A body without either keyword, or with `additionalProperties: false`, is flattened as before.

### A mistake in a schema costs its keyword, not the tools

One schema with a mistake took a tool away, or every tool: an empty `name:` in YAML is `null`, over which generation failed, and `type: int` went into the tool as written, where the official SDK client refuses it and with it the whole tool list. `validate()` said nothing. Now the tool is made, a validator can compile its schemas, and an `INVALID_SCHEMA` warning of `validate()` and `getDiagnostics()` names the place and the value. The document stays valid.

| In a schema | In the tool |
| --- | --- |
| `null`, or anything else that is no schema, where one belongs | `{}`; left out under `not`, `if`, `then`, `else`, `contains`, `propertyNames`, `contentSchema` and `unevaluated*`, where `{}` could refuse values |
| A keyword with a value JSON Schema 2020-12 does not allow: `type: int`, `minLength: '1'`, `required: true`, `allOf` that is no list | Left out |
| `enum: []`, and a `$dynamicRef` to another document: both are allowed, but a client's validator refuses the first and cannot follow the second | Left out |
| `required` or `type` that names something twice, `required` with an entry that is no string | The list without that entry |
| A `pattern`, or a name in `patternProperties`, that does not compile with the `u` flag, as JSON Schema asks | Written so that it does, with no warning, since it means the same: without its needless backslashes (`\-`, `\:`), and with one for a `-` beside a `\w` in a class (`[\w-.]`) and for a `{`, `}` or `]` that stands for itself (`^{a}$`). Else left out, and so is what means something else in another language (`\Z`, `a{,3}`, `[^]]`); `patternProperties` stays, also when no name is left |
| `items` as a list of schemas | `prefixItems`; `additionalItems` beside it is left out. Where the document's `jsonSchemaDialect` is one that has such lists (all before 2020-12), a warning says only that `additionalItems` is lost |

The tool never refuses a value the document accepts because of this. So keywords that read the one left out go with it (`additionalProperties` with `properties`, `then` and `else` with `if`), and what is [above a cut or a cycle](#a-cut-or-a-cycle-never-makes-a-schema-refuse-what-the-document-accepts) also holds above a schema that lost a keyword: a `not` over it is left out, a `oneOf` becomes `anyOf`.

A request is still made as the keywords the document wrote say, so a mistake does not change which inputs a tool takes. A body that was one `body` input because of a `patternProperties` or `not` stays one, also where that keyword is left out: inputs could not take the properties it does not name. A body that was split into its properties stays split, also with `type: Object` and `nullable: true`: without its `type` it accepts `null` as it is, and is not wrapped in the `anyOf` that a nullable body without a `type` gets. The one exception is `properties` written as a list. It used to make inputs named `0`, `1` and so on. Now it names no properties: the body is one `body` input, or, inside an `allOf`, is split into the properties the other members name.

At most 100 mistakes are listed, and one `DIAGNOSTICS_TRUNCATED` warning then says how many more there are, so that a mistake made on every property does not take the place of the warnings about the tools.

The schemas in `dependencies`, a keyword of older drafts that validators still read, are now converted (`nullable`, `example`, `maxSchemaDepth`) and checked like all others.

### The names of a component are not in the tools

A component of OpenAPI 3.1 or later can name itself (`$id`, `$anchor`, `$dynamicAnchor`) and its dialect (`$schema`). Dereferencing copied the names to every place that refers to the component. A tool that used it twice, such as an order with a billing and a shipping address, then held two schemas of one name: the official SDK client refused it, and with it the whole tool list. They are left out now, since the references are resolved and nothing uses them. A tool's schemas are JSON Schema 2020-12, whatever `$schema` a component had.

Two cases keep a name:

- **A reference that is still there.** A recursive component can refer to itself by its `$id`, and a `$dynamicRef` is not resolved. A tool with such a reference keeps the names. When the component is there more than once, the first keeps the name as written, a further `$id` gets `?copy=2` (`?copy=3`, ...), a further anchor is left out, and a `$dynamicRef` to it is written as `$ref`.
- **`dereference: false`.** The schemas keep every name, because a `$ref` can use it.

A value of an `x-` extension or of `externalDocs` is no schema, and stays in the tool as written, an `$id` in it too. But a client looks for names there as well, and refused a tool in which such an `$id` or anchor was there twice, or was no valid name. Then those names are left out of all such values of the tool.

An `$id` is always left out when it has more than 1,000 characters (255 with a letter outside ASCII), those of the `$id` around it included.

### A `$ref` to a name of a schema

In OpenAPI 3.1 and later a `$ref` can name a schema by its `$anchor` or `$dynamicAnchor` (`#size`), and in a schema with its own `$id`, a `$ref` that starts with `#` leads from that schema, not from the document (`#/$defs/note`, and `#` for the schema itself). The library read both from the root of the document, found nothing, and put `{}` in the tool without a word. They are now replaced by the schema they name, as `#/components/schemas/Size` is:

```yaml
Order:
  properties:
    size: { $ref: '#size' } # before: {}, after: { type: string, enum: [S, M, L] }
Size: { $anchor: size, type: string, enum: [S, M, L] }
```

- An anchor belongs to the schema with the nearest `$id` around it, or to the document. A `$ref` finds only those of its own, as JSON Schema says. Of two schemas with one anchor, the outermost has it.
- A pointer that finds nothing in the schema with the `$id` is read from the document as before: strictly, `#/components/schemas/Pet` leads to nothing there, but documents have it.
- OpenAPI 3.0 and Swagger 2.0 have no such names, and nothing changes in them. A `$dynamicRef` is left as it is in every version.

A `$ref` that starts with `#` and leads to nothing, such as `#/components/schemas/Nope`, is still read as `{}`, in every version. It is now an `UNRESOLVED_REFERENCE` warning of `validate()` and `getDiagnostics()`, at the place of the `$ref`. The document stays valid. Where it also refers to another document, nothing changes: such a pointer fails the load, and a name such as `#nope` stays in the tool as written, now with the warning.

### `validate()` finds a mistake in a component

`validate()` read a document whose references all start with `#` as loaded, and what stands behind a reference was not checked. So it called a document valid that `generateTools()` refused: a path parameter in `components.parameters` without `required: true`, for example. Both read the same document now and give the same errors. Generation is unchanged: it refuses exactly what it refused before.

```typescript
// GET /orders/{id} has [{ "$ref": "#/components/parameters/Id" }], and that parameter is not `required: true`
await generator.validate();
```

Before: `{ valid: true }`. After:

```typescript
{
  valid: false,
  errors: [
    {
      message: "Path parameter 'id' must be required: true",
      path: '/paths//orders/{id}/get/parameters/0/required',
      code: 'PATH_PARAMETER_NOT_REQUIRED',
    },
  ],
}
```

- **One error for each use.** The path is the place of the reference, so a component that a hundred operations use gives a hundred errors, at most `MAX_DIAGNOSTICS`. One that no operation uses gives none: no tool needs it.
- **Also the other way round.** A document that was invalid only because a reference was not followed (an operation that is a `$ref`) is valid, as generation reads it.
- **`dereference: false` is as before.** Generation does not follow the references for validation either, so the two agree there too. `Validator` used on its own validates the document it is given.
- **Nothing is fetched and nothing is kept.** `getDocument()` returns the document as loaded until generation runs.

### A name a body requires without describing it is an input

JSON Schema lets `required` name a property that `properties` does not describe. For a body whose properties are the inputs, such a name was dropped, so no call could send it, and an API that checks its input refused it. It is now a required input that accepts any value (`{}`), exactly as if `properties` had it with an empty schema. A form (`application/x-www-form-urlencoded`, `multipart/form-data`) cannot say `null` or an empty list, so there the input accepts any value but these two.

| Request body schema | Before | Now |
| --- | --- | --- |
| `required: [a, z]`, `properties: { a }` | `a` | `a`, and `z` with any value |
| The same in a form | `a` | `a`, and `z` with any value but `null` and `[]`, which a form cannot say |
| The same with `additionalProperties: false` | `a` | `a`, and a `PARAMETER_IGNORED` diagnostic for `z`: the body allows no such property, so nothing it accepts can be sent |
| `z` is `readOnly` | `a` | `a`: a request does not have it |

A call that left `z` out is refused now, by the client or by `buildHttpRequest`. In an optional body `z` is an optional input, like every property of one. When a parameter is called `z` too, both are renamed ([conflicts](./parameter-conflicts.md)).

### What a request sends beside the plain case

`buildHttpRequest` read some things documents write only in their plain form. Everything that changes is in this table:

| In the document or the input | Before | Now |
| --- | --- | --- |
| A query in a path key: `/feed?format=json`, input `q` | `/feed?format=json?q=a` | `/feed?format=json&q=a` |
| A fragment in a path key: `/bucket#acl`, input `q` | `/bucket#acl?q=a` | `/bucket?q=a` |
| A raw `%` in a path key: `/sale/100%` | `/sale/100%` | `/sale/100%25` |
| A tab or line break in a path key, and spaces or control characters at its end: `/pets `, input `q` | `/pets ?q=a` | `/pets?q=a`, as a URL parser reads the key. A space before a `?` of the key stays, as `%20` |
| A query in a path key beside a whole query of one value, such as JSON | `/feed?format=json?%7B%22a%22%3A1%7D` | `RequestBuildError` (`WHOLE_QUERY_CONFLICT`) |
| A path key whose segment starts with a parameter: `/files/%3Bv={id}`, `/files/.;v={id}` | `RequestBuildError` | Filled as it is written, as `/files/;v={id}` was. One that starts with `..;` is still refused |
| An empty value before a `;` of the path key, or before a value in style matrix: `/files/{id};v=1`, `/files/{id}{v}` | `/files/;v=1` | `RequestBuildError` (`INVALID_PATH`), as for `/files/{id}` |
| An empty value, `.` or `..` before the `?` or `#` of a path key: `/files/{name}?raw=1` | `/files/..?raw=1` | `RequestBuildError` (`INVALID_PATH`), as for `/files/{name}` |
| A server URL with a query, or a server URL or `baseUrl` with a fragment: `/v1?key=k` | `/v1?key=k/items` | `RequestBuildError`. A `baseUrl` with a query, of the request or in `LoadOptions`, is as before ([Request Builder](./request-builder.md#server-urls)) |
| A tool made by an earlier version with a `LoadOptions.baseUrl` that has a query, and kept as JSON | Sent | `RequestBuildError` (`INVALID_BASE_URL`): make the tool again, or pass `baseUrl` to `buildHttpRequest` |
| A name the input chooses (a property of an exploded object) that stands in the query of the path key or of a `baseUrl` | Sent | `RequestBuildError` (`RESERVED_NAME`) |
| A name the input chooses that is the name of a credential in brackets: `[api_key]`, `api_key]` | Sent beside the credential | `RequestBuildError` (`RESERVED_NAME`), as for `api_key[]` |
| A name the input chooses that is a part of another parameter's name, or more than it: `filter` or `filter[owner][x]` beside `filter[owner]` | Sent | `RequestBuildError` (`RESERVED_NAME`): the other parameter would lose its value |
| An object for a parameter or an exploded form field whose input schema takes none: `type: string`, `anyOf` a text and `null` | Its properties as parameters or fields of their own | `RequestBuildError` (`UNSUPPORTED_VALUE`) |
| A server URL or `baseUrl` without a host: `https://` | - | `RequestBuildError`: a request needs a host |
| A credential that is a whole `Cookie` header, beside a cookie parameter | `Cookie: theme=dark`, without the credential | `Cookie: s=1; theme=dark` |
| A default of a server variable that holds `$&` | A part of the URL twice, or a refusal | The default as it is written |
| A form body in `application/x-www-form-urlencoded; charset=utf-8` | `{"a":"x"}` | `a=x`, the header unchanged. A list or a number is refused, as without the parameters |
| A multipart body in `multipart/form-data; boundary=x` | `{"a":"x"}` | A multipart body with a boundary of its own |
| A text in `application/json; charset=utf-8` | `x` | `"x"`. JSON you wrote yourself is quoted a second time: pass the value ([Body media types](./request-builder.md#body-media-types)) |
| A text in `application/*` or `application/*+json` | `x` | `"x"`, as `application/json` |
| A body in a range (`*/*`, `application/*+json`) | `content-type: */*` | The type the value is sent in, such as `application/json`; a text in `image/*` is as before, in `application/octet-stream` |
| A list in `application/jsonl` or `application/x-ndjson` | `[{"a":1},{"a":2}]` | One JSON text per line |
| A `spaceDelimited` or `pipeDelimited` object | `o=a%2C1%2Cb%2C2` | `o=a%201%20b%202`, `o=a%7C1%7Cb%7C2` |
| A list of objects in a form without an Encoding Object | `RequestBuildError` | One pair per item, its JSON text |
| A `Blob` or bytes inside a JSON value | `{}`, or `{"0":1}` | `RequestBuildError` |
| Bytes as the whole body, not marked binary | `{}`, or `{"0":1}` | The bytes |
| A `Blob` or bytes in a query, path, header or cookie parameter, or in a field of a urlencoded form | Left out, `{}`, or numbers such as `0=1&1=2`; a cookie in the default style was refused | `RequestBuildError` (`UNSUPPORTED_FILE`) |
| A cookie value with a space, `;`, `"` or a character above U+00FF | `RequestBuildError` | Percent-encoded |
| A form as the `content` of a cookie | `c=a=1&b=x` | `c=a%3D1%26b%3Dx` |
| `null` for a required JSON `content` parameter | `RequestBuildError` | `null` |
| An entry of a mapper written by hand with the name of a security entry | Sent beside it, or in its place | Left out, as in a generated tool |
| `page.size` or `page size` in an exploded query object beside a parameter `page_size`, and `user_id` beside `user.id` | Sent | `RequestBuildError`: many servers read both as one name |

Every `RequestBuildError` has a `code` now. When a `{name}` in the query of a path key has no value, the message and `context.path` show that query, not the whole key. See [Request Builder](./request-builder.md#errors).

### What a reference within the document can lead to

A `$ref` that starts with `#` holds a JSON Pointer, percent-encoded (RFC 6901, section 6). In a document that refers to no other it was not decoded, and it became an object whatever it led to.

Programs that make one document of several files write such references: `swagger-cli bundle` writes `parameters: { $ref: '#/paths/~1orders~1%7BorderId%7D/get/parameters' }` for a list that two operations share. A document like that failed validation, and with `validate: false` its tools had parts missing. Now it gives the tools of its files.

| | Before | Now |
| --- | --- | --- |
| `#/components/schemas/My%20Pet`, where the schema is called `My Pet` | `{}`, with a warning | The schema |
| The same, where the schema itself is called `My%20Pet` | The schema | The same |
| A `$ref` to a list | An object with the entries of the list | The list |
| A `$ref` to a text or a number | `{}` | The value |
| `#/components/schemas/Alias/properties/id`, where `Alias` is a `$ref` itself | `{}`, with a warning | What the pointer finds in the schema that `Alias` leads to |

The last one is no pointer of RFC 6901, but some bundlers write it when several files share one. At each step, a key that stands beside the `$ref` counts first, and then what the `$ref` leads to. A pointer that leads round in a circle still becomes `{}`, with the warning.

### An example that refers to itself, as .NET writes it

.NET can give an object in an answer an `$id`, and write `{ "$ref": "1" }` where the same object comes again ([`ReferenceHandler.Preserve`](https://learn.microsoft.com/en-us/dotnet/standard/serialization/system-text-json/preserve-references), or `PreserveReferencesHandling` of Json.NET). An example taken from such an answer has them too:

```json
{ "$id": "1", "name": "Rex", "owner": { "$id": "2", "name": "Ann", "pets": [{ "$ref": "1" }] } }
```

The library took `"1"` for the name of a file. The load failed (`Cannot read $ref "1"`), or, in OpenAPI 3.1, the example held itself. Now such an example stays as it is written, in every version, also in a file that a `$ref` leads to.

This is so where the text of the `$ref` is a plain word (letters, digits, `_` and `-`) and an object in an example or a `default` of the same document has it as its `$id`. In an extension, and in a file that a `$ref` leads to, only a number counts, since both can hold schemas, whose names are words. Any other `$ref` is read as before: `rex.json` is a file.

### Merge keys are read in every YAML document

A merge key puts the fields of one map into another. YAML 1.2 left them out, but common parsers still read them (PyYAML, `js-yaml` 3 and 4), and API descriptions have them. The library read them only in a document that starts with `%YAML 1.1`. In any other the map was a field called `<<`, and a tool had an input or a keyword of that name:

```yaml
Animal: &animal { type: object, required: [id] }
Dog: { <<: *animal, title: A dog }
# before: { "<<": { type: object, required: [id] }, title: A dog }
# after:  { type: object, required: [id], title: A dog }
```

- A field of the map itself counts before one that is merged into it, and of several maps (`<<: [*a, *b]`) the first counts.
- A file that a `$ref` leads to is read the same way.
- A `<<` that is neither a map nor a list of maps is a `ParseError` now: `Failed to parse YAML: Merge sources must be maps or map aliases at line 3, column 5`. To have a field of that name, put it in quotes.

### Fields that only add

`x-parameter-content-type` and `x-parameter-whole-query` on input properties, `wholeQuery` on a mapper entry, `queryString` on a built request, `metadata.servers[].name` and `metadata.servers[].fromBaseUrl`, `metadata.responseStream` and `responseHints.streaming`, `LoadOptions.documentUri`, `rule`, `reference`, `base`, `resolved` and `path` on the `context` of a `ParseError`, `context.reason` on an `SsrfError`, `metadata.responseStatusRanges` and the type `ResponseStatusRange`, `upgradeSwagger2` with its options (`documentUri`, `maxEntries`) and result types (`document`, `diagnostics`, `parameterIndexes`, `tooLarge`), `MAX_MEDIA_TYPES_PER_LIST` and `MAX_CONVERSION_ENTRIES`, and the `OAS20` types, the `SWAGGER_*` conversion codes (and `DEREFERENCE_REQUIRED` and `INVALID_BASE_PATH`, validation errors for a Swagger 2.0 document), the `info` severity of a diagnostic and `SpecDiagnostic.document`, and the new warnings (`INVALID_PARAMETER_CONTENT`, `DUPLICATE_PARAMETER`, `PARAMETER_NAME_NOT_STRING`, `REQUIRED_INPUT_ACCEPTS_NOTHING`, `SCHEMA_DEPTH_REDUCED`, `UNSUPPORTED_STREAMING_REQUEST_BODY`, `REQUEST_BODY_WITHOUT_MEDIA_TYPE`, `COOKIE_CONTENT_NOT_SENDABLE`, `QUERYSTRING_WITH_QUERY_CREDENTIAL`, `INVALID_SELF`, `REFUSED_SELF`, `UNRESOLVABLE_SELF`, `BASE_URI_TOO_LONG`; a valid document stays valid, apart from a 3.2 document whose `$self` is not a URI reference, which `validate()` now rejects with `INVALID_SELF`). `fromArazzo` rejects a `loadOptions.documentUri` with an `ArazzoError` (see [Arazzo Workflows](./arazzo.md#sources)).

### If you wrote your own request builder

An older request builder (such as the manual walkthrough in [Getting Started](./getting-started.md)) does not know `wholeQuery`, nor a `serialization.contentType` on a path, query, header or cookie entry, so it serializes those parameters wrongly. Check every mapper entry of the tools you serve:

```typescript
function needsMediaType(entry: ParameterMapper): boolean {
  return entry.wholeQuery === true || (entry.type !== "body" && entry.serialization?.contentType !== undefined);
}

tool.mapper.filter(needsMediaType).map((entry) => entry.inputKey);
// ['coordinates', 'X-Filter'] for a query and a header parameter defined with content
```

For a flagged entry a builder that only does `String(value)` sends `coordinates=%5Bobject+Object%5D` and a header `X-Filter: [object Object]`, where `buildHttpRequest` sends `coordinates=%7B%22lat%22%3A1%7D` and `X-Filter: {"a":1}`; for a `wholeQuery` entry it sends `query=%5Bobject+Object%5D`, where the query string should be the serialized value alone. Either handle them (see [Request Builder](./request-builder.md)) or call `buildHttpRequest`. Also check for `style: 'cookie'` entries, for input keys that changed with the override rule, and for the rules on names, path values, header values and `null` above.

## Known gaps

What the library does not do yet. These exist today and apply as stated; each is planned unless noted.

**Swagger 2.0**

- A 2.0 document needs `dereference: true`; `dereference: false` is refused (`DEREFERENCE_REQUIRED`). To read no other document, use `secureDefaults` or `allowedProtocols: []`.
- A 2.0 document with no `host` has a relative server URL (`SWAGGER_RELATIVE_SERVER_URL`) unless it is loaded with `fromURL` or a web `documentUri`, and the validator's `NO_SERVERS` warning does not know the retrieval URI, so it appears even then. A `buildHttpRequest` call on a relative server needs `baseUrl`.
- `collectionFormat: tsv` has no OpenAPI 3.0 style: the array is sent comma-separated, in a query, a path, a header or a form field. A `multi` array in a path or header, and a nested array's `collectionFormat`, are comma-separated or ignored too (`SWAGGER_UNSUPPORTED_COLLECTION_FORMAT`).
- A global `in: formData` parameter is not a component: operations that use it carry it in their request body.
- The converter drops `additionalItems` (`SWAGGER_NOT_CONVERTED`), but copies the other JSON Schema keywords the 2.0 Schema Object does not allow (`patternProperties`, `dependencies`, `const`, `id`, `$schema`, `definitions`) as written, because generated tools use them. The converted document is then **not valid OpenAPI 3.0**: the official 3.0 schema rejects each of them (a Schema Object with `patternProperties`, `const`, `dependencies`, `id`, `$schema` or `definitions` does not validate), although the document converts and generates tools.
- An `oauth2` definition with an unknown `flow`, or a definition of an unknown `type`, is not converted. A requirement that names it is dropped (`UNRESOLVED_SECURITY_SCHEME`) and an operation left with no requirement is skipped (`UNSATISFIABLE_SECURITY`), whether or not other schemes exist; an operation with another requirement that names a convertible scheme is generated with that one.
- `ws` and `wss` in `schemes` make no server: an HTTP operation is never sent over them. A document whose `schemes` holds only those takes the scheme of its retrieval URI, else `https` (`SWAGGER_ASSUMED_SCHEME`).
- Limits (see [Limits](#limits)): at most 32 distinct media types are kept from one `consumes` or `produces` list, and a conversion that would create more than 1,000,000 entries (media types of bodies and responses, form encodings, response headers, form properties) is refused with a `ParseError`. From 2.12.1 on, the entries of an object that several places share count each time it is read again.
- A form with a file field is sent only as `multipart/form-data`, even when `consumes` lists only urlencoded; a 2.0 form has no way to say a part's `contentType` or headers.
- With `validate: false`, a `formData` parameter without a usable `name` is dropped (`SWAGGER_INVALID_VALUE`); validation rejects the document (`MISSING_PARAMETER_NAME`).
- What the two languages cannot say in the same words is listed under [What is not the same as writing the API in OpenAPI 3](#what-is-not-the-same-as-writing-the-api-in-openapi-3): the body parameter's name, media types appearing only where used, `type: file` against `format: binary`, one OAuth flow per scheme.

**OpenAPI 3.2**

- The 3.2 features marked "Not yet (planned)" in the table above.
- The new security scheme fields (`oauth2MetadataUrl`, `deprecated`, the `deviceAuthorization` flow) are typed but not surfaced in `metadata.security`.
- Tag `parent` is not used by `includeTags` / `excludeTags`: filtering by a parent tag does not include operations tagged with its children.
- An operation that streams on `200` (an `itemSchema` and no `schema`) and returns a JSON error on `404` has an `outputSchema` that describes the error alone: the stream is in `metadata.responseStream`.

**Every version**

- A schema that contains itself is described once, and any value is accepted where it comes again (`RECURSIVE_SCHEMA`): a category with a list of categories describes the outer category only. A `$ref` within the tool would say it all, but not every client can follow one: the official SDK client of v1 refuses the whole tool list over a reference it cannot follow.
- A request body without a `content` (`requestBody: { required: true }`) gives a tool without a body input, and no diagnostic says so.
- In a response, a preferred media type that has no schema hides a sibling media type that does: with `application/json: {}` next to a `text/plain` schema, a success response accepts any value ([A success response without a schema](./response-schemas.md#a-success-response-without-a-schema)) and an error response gives no output schema.
- A multipart part is marked as a file (`serialization.binary: true` on its mapper entry) for `format: binary` and for a schema with `contentMediaType` and no `type`, but not for the bare OpenAPI 3.1+ spelling of a binary part (`{}`, or a schema with only a `description`), nor for `type: string` with `contentMediaType` (read as an embedded string payload, not a file). With a `Blob` the request is the same under all five: each goes out as a file part with the `Blob`'s content type, because `buildHttpRequest` decides a file part from the value, so only what reads the mapper sees the difference. Write `type: string, format: binary` (the spelling the official 3.1 and 3.2 test document `media-type-examples.yaml` uses for a binary part) to have the part marked.
- A whole request body of `application/octet-stream` with no `schema` is read as bytes ([Bodies without a schema](./parameter-conflicts.md#bodies-without-a-schema)), but one whose schema is `{}` or has only a `description` (in OpenAPI 3.0 and 3.1+ alike), or is `type: string` with `contentMediaType` (3.1+), is not marked binary (`serialization.binary`). The request is the same: `buildHttpRequest` sends a `Uint8Array`, a `Blob` or a string as it is, so only what reads the mapper sees the difference. To have the mark, write the schema as `type: string, format: binary`, or in 3.1+ as `contentMediaType: application/octet-stream` with no `type`.
- A tuple `items` (a list of schemas, the JSON Schema draft-04 form that OpenAPI 3 does not allow) becomes `prefixItems` in a document declaring OpenAPI 3, but `additionalItems` beside it is left out (`INVALID_SCHEMA`): it would be `items` now, which a validator of an older draft applies to every item. In a Swagger 2.0 document the tuple becomes `items: {}` (`SWAGGER_NOT_CONVERTED`).
- When a document refers to another file or URL, what is beside a `$ref` is merged into the target, in all of its documents and in every version: a keyword beside the `$ref` replaces the target's. Only a keyword that limits a schema of the entry document applies together with the target, when that document declares 3.1 or later (see [`$ref` beside other keywords](#ref-beside-other-keywords)).
- In a form body the comma that joins a non-exploded array or object is percent-encoded (`ids=1%2C2%2C3`), where a query string has it raw (`ids=1,2,3`); a server that decodes the form reads the same text. `allowReserved: true` keeps it raw, but then a comma inside an item too.
- The indexed array conventions that go beyond the specification (`expand[0]`, `line_items[0][price]`, `items[][key]`) are not produced, so an array of objects in a `deepObject`, a query parameter or a form field with a `style` is a `RequestBuildError`. In a form field without an Encoding Object each object is its JSON text.
- Only the `encoding` map of the media type is read. The OpenAPI 3.2 `prefixEncoding` and `itemEncoding`, and an Encoding Object's own nested `encoding` (for a multipart part that is itself multipart), are not.
- Several files in one multipart field are a `RequestBuildError` when its Encoding Object has `style`, `explode` or `allowReserved`, which are for texts. Without an Encoding Object, or with one that has none of the three, each file is its own part.
- One default media type of a multipart part is not written: `application/octet-stream` for a base64 text (`format: byte` or `contentEncoding`), which is sent as it is, in a text part. An Encoding Object with a `contentType` writes it.
- An Encoding Object `headers` entry is sent in a multipart part only when its `schema` fixes one value (`const`, or an `enum` of one member): a Header Object has no value of its own and the input has no place for one.
- A document with no retrieval URI (`fromJSON` or `fromYAML` without `documentUri`) resolves a relative external `$ref` against an absolute `$self` when it has one, and otherwise against the process working directory. With a retrieval URI (`fromURL`, `fromFile`, `documentUri`) it resolves against that, whatever `$self` says.
- A local reference (`#/...`) that leads nowhere becomes `{}`, with a warning (`UNRESOLVED_REFERENCE`) and no error. Only a reference that names the document by its URI is checked (rule `missing-target`). When the document also refers to another one, a pointer that leads nowhere fails the load, and an anchor that no schema has stays in the tool, with the same warning.
- The `$self` of a document reached through a `$ref` is not read: a relative reference inside it resolves against the URL or path it was fetched from.
- A relative reference under a Schema Object with its own `$id` resolves against that `$id` in a document declaring 3.1, because the reference resolver applies nested `$id` scopes there. In a document declaring 3.0 or 3.2 it resolves against the document's base URI instead. Under a Schema Object with its own `$id`, only an absolute `$ref` that names the document's own URI is rewritten to a local reference (a relative one is not), and not even that one in a document where the reference resolver applies `$id` scopes (declaring 3.1, or naming a JSON Schema dialect or an `$id` of its own) and another document has to be read: it is left as written.
- A `$ref` to the document's own URI is resolved locally only when its fragment is empty or a JSON Pointer; a plain-name fragment (`#Pet`, an `$anchor`) after that URI is left to the reference resolver.
- The `$id` and `$anchor` of a schema in another document are not looked up. A `$ref` there to an anchor of the same document (`#size`) stays in the tool as written, and a client can follow it only if the schema with the anchor is in the tool too. A `$ref` by the `$id` of a schema (`https://shop.example/schemas/gift`) is a URL to read, except where that schema is in the document of the `$ref`, and this one declares 3.1 or names a JSON Schema dialect or an `$id` of its own.
- In a document declaring 3.1 that also refers to another one, `#/components/...` in a schema with its own `$id` fails the load: the reference resolver reads it from that schema.
- A Security Requirement that names a scheme by the URI of another document is dropped (`UNRESOLVED_SECURITY_SCHEME`); schemes of other documents are never read.

---

**Related:** [API Reference](./api-reference.md) | [Configuration](./configuration.md) | [Error Handling](./error-handling.md) | [Architecture](./architecture.md)
