# Configuration

[Home](../README.md) | [Getting Started](./getting-started.md) | [API Reference](./api-reference.md)

---

## LoadOptions

Passed to factory methods (`fromURL`, `fromFile`, `fromYAML`, `fromJSON`).

```typescript
const generator = await OpenAPIToolGenerator.fromURL(url, {
  dereference: true,
  baseUrl: "https://staging.api.example.com",
  headers: { Authorization: "Bearer token" },
  timeout: 15000,
  validate: true,
  followRedirects: true,
  refResolution: {
    allowedProtocols: ["https"],
    blockedHosts: ["evil.com"],
  },
});
```

| Option            | Type                                   | Default | Description                                                                                                                                                                                         |
| ----------------- | -------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dereference`     | `boolean`                              | `true`  | Resolve all `$ref` pointers in the spec; `false` keeps those of schemas (see [Without dereferencing](#without-dereferencing)). The names of a schema (`$id`, `$anchor`, `$dynamicAnchor`) and its `$schema` are then not in the tools ([why](./openapi-versions.md#the-names-of-a-component-are-not-in-the-tools)); with `false` they are. A Swagger 2.0 document needs it: it is converted to OpenAPI 3.0 once dereferenced, so `false` is refused (`DEREFERENCE_REQUIRED`: `generateTools()`, `generateTool()`, `lint()` and `score()` throw a `ParseError`, `validate()` returns the error). To read no other document, keep it `true` and use `secureDefaults` or `refResolution.allowedProtocols: []` |
| `baseUrl`         | `string`                               | `''`    | Override server URLs from the spec (each server keeps its `name` and `description`)                                                                                                                 |
| `documentUri`     | `string`                               | -       | Where the document was retrieved from: what its relative `$ref`s are read against, and one of the URIs that name it. An absolute `http`, `https` or `file` URI of at most 2,048 characters without user information, fragment or (for `file:`) host, else `LoadError` before anything is fetched or read. Replaces the URL or file `fromURL` / `fromFile` read. Not `baseUrl`: it never changes `servers` of an OpenAPI 3 document; for a Swagger 2.0 document with no `host` it is where the server's host and scheme come from. See [Document URI](#document-uri) |
| `headers`         | `Record<string, string>`               | `{}`    | Custom HTTP headers for URL loading. Sent only to the spec URL's origin: dropped once a redirect leaves it, and never sent to external `$ref` hosts                                                 |
| `timeout`         | `number`                               | `30000` | HTTP request timeout in milliseconds, for each redirect hop, its name lookup included                                                                                                                                                                |
| `validate`        | `boolean`                              | `true`  | Validate the document with the rules of the version it declares, at the first `generateTools()` / `generateTool()` — see [OpenAPI Versions](./openapi-versions.md). `false` skips it; the declared version is still read when the document is loaded: `getSpecVersion()` reports it, and a version the library cannot process or one newer than 3.2 is also recorded in `getDiagnostics()`. A Swagger 2.0 document is converted either way, and the conversion's `SWAGGER_*` findings are recorded. `generator.validate()` is not affected by this option: it always validates, and dereferences first when the document has a `$ref` that does not start with `#` |
| `followRedirects` | `boolean`                              | `true`  | Follow HTTP redirects when loading from URL                                                                                                                                                         |
| `refResolution`   | `RefResolutionOptions`                 | `{}`    | Security settings for `$ref` resolution |
| `secureDefaults`  | `boolean`                              | `false` | One-flag strict posture for untrusted specs: redirects off, external `$ref` resolution disabled, and `maxTotalSchemaNodes` 10,000,000 for a document of any length unless set (a reference to the document's own URI is not external: it is still resolved, without a fetch). Explicit values win **per key** — tightening one `refResolution` knob keeps the rest of the preset |
| `overlays`        | `OverlayDocument \| OverlayDocument[]` | -       | OpenAPI Overlay 1.0 docs applied before dereferencing/validation — see [Curation](./curation.md); an action that matches nothing leaves an `OVERLAY_TARGET_UNMATCHED` diagnostic                    |

### RefResolutionOptions

Controls how external `$ref` pointers are resolved during dereferencing. See [SSRF Prevention](./ssrf-prevention.md) for details.

| Option             | Type       | Default             | Description                         |
| ------------------ | ---------- | ------------------- | ----------------------------------- |
| `allowedProtocols` | `string[]` | `['http', 'https']` | Protocols allowed for external refs. A relative `$ref` is checked as the absolute URL it resolves to, and a local path counts as `file`: a multi-file spec on disk needs `file`, which lets the document read any file the process can read (see [Trust Model](./ssrf-prevention.md#trust-model)) |
| `allowedHosts`     | `string[]` | `[]` (all allowed)  | Whitelist specific hostnames        |
| `blockedHosts`     | `string[]` | `[]`                | Additional hosts to block: names, or addresses (which also block the names resolving to them) |
| `allowInternalIPs` | `boolean`  | `false`             | Disable built-in SSRF protection    |
| `maxDocuments`     | `number`   | `10000`             | Most referenced documents one load reads (rule `too-many-documents`) |
| `maxTotalBytes`    | `number`   | `104857600`         | Most bytes all referenced documents may hold together (rule `too-large`) |

The lists must be arrays of strings and `allowInternalIPs` a boolean, as must `followRedirects` and `secureDefaults`: a value of another type is a `LoadError` that names the option (`null` and `undefined` are the default).

Host entries match case-insensitively and ignore trailing root dots and IPv6 brackets: `['internal.corp']` also blocks `internal.corp.` and `INTERNAL.CORP`.

A `$ref` that no resolver may read fails with a `ParseError` that names the reference, its base, the rule that refused it and the option that would allow it, and carries them in `error.context`: see [When a Reference Cannot Be Read](./ssrf-prevention.md#when-a-reference-cannot-be-read).

### Document URI

A relative `$ref` (`./schemas/pet.json`) is read against the document's **retrieval URI**:

| Loaded with | Retrieval URI |
| --- | --- |
| `fromURL` | The final URL after redirects, without user information or fragment |
| `fromFile` | The file's `file:` URL |
| `documentUri`, any factory | `documentUri` |
| `fromJSON`, `fromYAML` without `documentUri` | None: relative references resolve against an absolute `$self` of a 3.2 document, else against the process working directory, as in earlier releases |

```typescript
const generator = await OpenAPIToolGenerator.fromJSON(spec, {
  documentUri: "file:///tmp/petstore/openapi.json",
  refResolution: { allowedProtocols: ["file"] },
});
```

For a Swagger 2.0 document the retrieval URI has a second use: when the document has no `host`, an `http` or `https` retrieval URI supplies the server's host and (without `schemes`) its scheme. A `file:` URL, which `fromFile` records, supplies neither, so such a document keeps a relative server URL (`SWAGGER_RELATIVE_SERVER_URL`); see [Servers](./openapi-versions.md#servers-host-basepath-and-schemes).

`$self` (OpenAPI 3.2) names the document but never moves where its references are read from, whenever a retrieval URI exists (see [The `$self` Field](./ssrf-prevention.md#the-self-field)). A `$ref` to the document's own URI (its retrieval URI or `$self`) is resolved from the document, with no fetch, also under `secureDefaults`.

The base changes which URL a relative reference becomes, never which URLs may be read: the result passes `allowedProtocols`, `allowedHosts`, `blockedHosts` and the internal-address check like an absolute reference. A `documentUri`, a `$self` and a retrieval URI each have at most 2,048 characters. `documentUri` is checked first, so a bad value costs no request and no file read. The messages, the limits and what counts as the same document are in [SSRF Prevention](./ssrf-prevention.md#base-uris-and-relative-references).

---

### Without dereferencing

With `dereference: false`, nothing is fetched and the schemas of a tool keep their `$ref`s as the document has them (`{ $ref: '#/components/schemas/Order' }`), so the client has to know the components. One that leads to nothing in the document is a warning (`UNRESOLVED_REFERENCE`). `getDocument()` returns the document as it was loaded.

What is no schema is still read, as a tool cannot be made without it: a parameter (of an operation or a path item), a request body, a response, a media type of one of these (OpenAPI 3.2) and a security scheme that is a reference is replaced by what it names in the document. The reference is a fragment with a JSON Pointer (`#/components/parameters/Limit`; `~1`, `~0` and percent-encoding work), or the URI of the document (its [`documentUri`](#document-uri) or `$self`) with one, and can lead to another reference. Keywords beside the `$ref` are not used, as with `dereference: true`.

A reference that cannot be read (it names another document, points to nothing or leads round in a circle) has the same effect as one that `dereference: true` leaves unread under `secureDefaults`:

| Reference | Effect | Diagnostic |
| --- | --- | --- |
| Parameter, request body | The operation makes no tool | `UNRESOLVED_REFERENCE` |
| Response | The response is ignored | `UNRESOLVED_REFERENCE` |
| Media type of a request body | The tool takes no body input | `UNRESOLVED_REFERENCE` |
| Media type of a response | Its schema is not read | `UNRESOLVED_REFERENCE` |
| Media type of a parameter | The input accepts any value | `INVALID_PARAMETER_CONTENT` |
| Security scheme | The requirement that names it is dropped; an operation left with none makes no tool | `UNRESOLVED_SECURITY_SCHEME`, `UNSATISFIABLE_SECURITY` |

A path item that is a reference makes no tools (`UNRESOLVED_REFERENCE`), also when it stays in the document.

## GenerateOptions

Passed to `generateTools()` and `generateTool()`.

```typescript
const tools = await generator.generateTools({
  includeOperations: ["getUser", "createUser"],
  excludeOperations: ["deleteUser"],
  includeDeprecated: false,
  includeAllResponses: true,
  preferredStatusCodes: [200, 201],
  maxSchemaDepth: 10,
  includeExamples: false,
  includeSecurityInInput: false,
});
```

| Option                              | Type                                                         | Default                          | Description                                                                                |
| ----------------------------------- | ------------------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------ |
| `includeOperations`                 | `string[]`                                                   | -                                | Only include these operation IDs                                                           |
| `excludeOperations`                 | `string[]`                                                   | -                                | Exclude these operation IDs                                                                |
| `filterFn`                          | `(op: OperationWithContext) => boolean`                      | -                                | Custom filter function                                                                     |
| `namingStrategy`                    | `NamingStrategy`                                             | -                                | Custom naming for conflicts and tool names                                                 |
| `preferredStatusCodes`              | `number[]`                                                   | `[200, 201, 204, 202, 203, 206]` | Preferred response codes (in order) for `includeAllResponses: false`; also picks the streamed response when several stream. A range key (`2XX`) is the fallback for codes the document does not list: see [includeAllResponses](#includeallresponses) |
| `includeDeprecated`                 | `boolean`                                                    | `false`                          | Include deprecated operations                                                              |
| `includeAllResponses`               | `boolean`                                                    | `true`                           | Include all status codes as anyOf union                                                    |
| `maxSchemaDepth`                    | `number`                                                     | `10`                             | Maximum schema nesting depth; deeper structures are truncated with a note                  |
| `maxSchemaNodes`                    | `number`                                                     | `25000`                          | Node budget per generated schema; a schema over it is cut shallower (`SCHEMA_DEPTH_REDUCED`); the tool fails with `SchemaError` when not even depth 1 fits, or when its extension meta, copied values or client-target inlining exceed it |
| `maxTotalSchemaNodes`               | `number`                                                     | `10000000`, more for a document of over 1,666,666 characters | Schema nodes all generated tools may hold together; past it generation stops with a `SchemaError` (`context.maxTotalSchemaNodes`). It also bounds the work, the text and what the tools hold beside their schemas ([details](#maxtotalschemanodes)). `Infinity` means unlimited, any other value that is not a positive number the default |
| `includeExamples`                   | `boolean`                                                    | `false`                          | Include parameter/media-type example values in schemas; those written in a schema are always kept |
| `includeSecurityInInput`            | `boolean \| string[]`                                        | `false`                          | Add security params to inputSchema; an array selects specific schemes                      |
| `inferAnnotations`                  | `boolean`                                                    | `true`                           | Infer MCP tool annotations from HTTP method semantics                                      |
| `maxToolNameLength`                 | `number`                                                     | `64`                             | Tool name length cap (clamped to MCP's 128 max); longer names get a hash suffix            |
| `includeTags` / `excludeTags`       | `string[]`                                                   | -                                | Filter operations by OpenAPI tags                                                          |
| `includeMethods` / `excludeMethods` | `HTTPMethod[]`                                               | -                                | Filter operations by HTTP method. A standard method (`get`, `query`, ...) matches in any case (`'GET'` works); an `additionalOperations` method (`'LINK'`) matches only exactly as written in the document in `includeMethods` (`'link'` does not match `LINK`), and in any case in `excludeMethods` (`'PURGE'` also excludes `Purge`). `excludeMethods` is a denylist: see [Filtering Operations](#filtering-operations) |
| `includePaths` / `excludePaths`     | `string[]`                                                   | -                                | Filter by path globs (`*` per segment, `**` across, `?` one char); a path key is matched as sent (`/%61dmin` is `/admin`). `excludePaths` also takes a key without its query and fragment: `/admin` leaves out `/admin?all=1` and `/admin#x` (it kept them before 2.12), which `includePaths` takes only as written |
| `readOnlyOnly`                      | `boolean`                                                    | `false`                          | Safety switch: only safe methods (`GET`, `HEAD`, `OPTIONS`, `TRACE`, `QUERY`); an extension can only take one out |
| `target`                            | `'claude' \| 'openai' \| 'gemini' \| 'strict'`               | -                                | Per-client schema dialect transforms — see [Client Targets](./client-targets.md)           |
| `descriptionStrategy`               | `'summaryOnly' \| 'descriptionOnly' \| 'combined' \| 'full'` | `'summaryOnly'`                  | How descriptions are assembled from summary/description/operationId; `full` also has the request body's description when its properties are separate inputs ([Curation](./curation.md#trimming-and-descriptions)) |
| `appendResponseSummary`             | `boolean`                                                    | `false`                          | Append a compact `Returns: ...` line from the output schema                                |
| `maxProperties`                     | `number`                                                     | -                                | Cap object nodes to their first N properties (drop noted), which still accept every value they did; root input params never dropped |
| `maxDescriptionLength`              | `number`                                                     | -                                | Ellipsis-truncate every schema description at N chars                                      |
| `stripExamples`                     | `boolean`                                                    | `false`                          | Remove all `examples` arrays from generated schemas                                        |
| `emitTypeSignatures`                | `boolean`                                                    | `false`                          | Render `metadata.typescript = { signature, declaration }` — see [Type Signatures](./type-signatures.md) |
| `emitMeta`                          | `boolean`                                                    | `false`                          | Emit the `dev.agentfront.openapi/operation` entry on tool `_meta` — see [Modern MCP Fields](./modern-mcp-fields.md) |
| `inheritDocumentIcons`              | `boolean`                                                    | `false`                          | Fall back to `info['x-logo']` as a tool icon when no extension icons exist |

### Filtering Operations

Filter which operations become tools by tag, method, path glob, operation ID, annotation safety, extension flags, or a custom function:

```typescript
const tools = await generator.generateTools({
  includeTags: ["public"],
  excludeMethods: ["delete"],
  excludePaths: ["/admin/**", "/internal/*"],
  readOnlyOnly: true, // only read-only operations survive
});
```

**What a path filter compares.** `includePaths` and `excludePaths` compare the key of a path with a glob, spelling with spelling. `/%61dmin` is `/admin` for them, as a client sends both alike, and a key with a `.` or `..` segment (also behind an encoded slash, as in `/public/..%2Fadmin`) is refused by validation and by `buildHttpRequest`. They do not know how the server reads a path: `/admin%2Fusers`, `/admin;v=1/users` and `/Admin/users` are not covered by `/admin/**`, though some servers serve one resource under all of them, and neither is `/{section}/users`, where a value can be `admin`. To keep a part of an API away from an agent when you do not trust the author of the document, list what is allowed (`includeOperations`, `includePaths`), and let the server check the credentials it gets.

**Method filters and OpenAPI 3.2.** Which operations a document has depends on the version it declares: the `query` operation and `additionalOperations` exist only in a document declaring 3.2 or newer; a 3.0 or 3.1 document is read with the eight classic methods (see [OpenAPI Versions](./openapi-versions.md)). So an `excludeMethods` list written for the eight old methods cannot be bypassed by a new method in such a document. A 3.2 document is different: `additionalOperations` accepts any HTTP method token, and a method the document adds later is in no denylist. `excludeMethods` is a denylist and cannot cover methods you have not seen; where a 3.2 document can add arbitrary methods, use `includeMethods` (an allowlist) or `readOnlyOnly`, which keeps only operations whose method is safe (an additional method never is, whatever an extension says):

```typescript
// Only these methods; any other method the document adds is left out
const tools = await generator.generateTools({ includeMethods: ["get", "query"] });
```

Spec authors can also exclude operations declaratively with `x-mcp: false` at the **root, path, or operation** level (operation wins, then path, then root — a root-level `false` flips the whole spec to opt-in). See [Annotations & Extensions](./annotations.md).

The original mechanisms still apply:

**By operation ID:**

```typescript
// Include only specific operations
const tools = await generator.generateTools({
  includeOperations: ["getUser", "createUser"],
});

// Exclude specific operations
const tools = await generator.generateTools({
  excludeOperations: ["deleteUser", "adminReset"],
});
```

**By custom filter:**

The `filterFn` receives an `OperationWithContext` -- the OpenAPI operation object extended with `path` and `method` properties. `method` is the canonical form: lowercase for a standard method (`"get"`, `"query"`), the key exactly as written for an `additionalOperations` operation (`"LINK"`). It only sees the operations the declared version defines:

```typescript
// Only GET operations
const tools = await generator.generateTools({
  filterFn: (op) => op.method === "get",
});

// Only operations tagged "public"
const tools = await generator.generateTools({
  filterFn: (op) => op.tags?.includes("public") ?? false,
});

// Combine: GET operations on /users paths
const tools = await generator.generateTools({
  filterFn: (op) => op.method === "get" && op.path.startsWith("/users"),
});
```

### maxSchemaDepth

Input, output and streamed-response item schemas are bounded to `maxSchemaDepth` levels of nesting (default `10`, minimum `1` — values below 1 are clamped so the root schema always keeps its properties). Nodes at the limit keep their scalar keywords (`type`, `description`, `format`, ...) but have child schemas stripped and `[Truncated: nested schema exceeds maxSchemaDepth]` appended to their description. Truncation covers all JSON Schema 2020-12 structural keywords (`properties`, `patternProperties`, `$defs`, `prefixItems`, `if`/`then`/`else`, `dependentSchemas`, compositions, ...). A cut never makes the schema refuse a value the document accepts: above a cut subschema a `not` or `if` is left out, a `oneOf` is read as `anyOf`, and so on ([details](./openapi-versions.md#a-cut-or-a-cycle-never-makes-a-schema-refuse-what-the-document-accepts)). This keeps pathological or deeply recursive schemas from flooding an agent's context window.

The bound is applied while schemas are converted, not only afterwards: conversion stops descending once it is past `maxSchemaDepth`, and a schema reused through `$ref` (a pagination envelope, a money or address type) is converted once and reused for its other occurrences. Generation cost therefore follows the size of the output, not the number of paths through the spec — a few-KB spec whose schemas each reference the same child twice, chained dozens of levels deep, generates in milliseconds instead of minutes.

No step before truncation recurses once per level of nesting: dereferencing, conversion, request-body flattening, and format resolution walk schemas with explicit stacks, so a chain of thousands of `$ref`s generates like a short one. (`allOf` members don't count toward the depth, because request-body flattening hoists their properties, so an `allOf` chain is walked to its end.) Truncation and the steps after it recurse once per level they keep, so a `maxSchemaDepth` in the hundreds or more can be too deep to process: generating that tool then fails with a `SchemaError` that names the option.

### maxSchemaNodes

The emitted schemas still spell every occurrence of a shared schema out, so a small spec can describe an enormous tree — for example, five properties per level that all reference the next level keep 5^10 nodes after depth truncation. `maxSchemaNodes` (default `25000`) caps several things for each tool.

**A schema over the budget is cut shallower, not dropped.** When an input, output or stream item schema exceeds the budget at `maxSchemaDepth` (its conversion or its truncated tree), that schema alone is built again at the deepest depth that fits, found by bisection, and the operation gets a `SCHEMA_DEPTH_REDUCED` warning naming the schema and the depth (`GET /item: its output schema exceeds the node budget of 25000 (maxSchemaNodes) at maxSchemaDepth 10, so it is cut at depth 5; raise maxSchemaNodes to keep more of it`). The result is exactly the schema `maxSchemaDepth` set to that depth gives. Only when not even depth 1 fits does generating the tool fail, with a `SchemaError` (`The output schema of GET /item exceeds the node budget of 20 (maxSchemaNodes) even cut at depth 1 ...`, `context`: `maxNodes`, `maxSchemaDepth`, `schema`); `generateTools()` skips that tool with a warning, like any other per-tool failure. The other limits below fail the tool as before, since a shallower schema would not make them smaller.

- Each generated input/output schema (and a streamed response's item schema): every JSON value in it counts — each schema object, each keyword's value, and everything inside those (`default`, `examples`, `enum`, `required`, `x-*`, ...). A schema with thousands of keywords, reached through many references, therefore cannot expand past the budget.
- The text of each of these schemas: 400 characters for each node of the budget, and never less than 10 million. Names of properties and keywords count, and so does a text in each schema that holds it: a hundred properties that share a description of 200,000 characters hold 20 million, though the document has it once. A schema with too much text is cut shallower like one with too many nodes, with the same warning.
- The conversion work for each parameter, request body, and emitted response: one node per schema visited, plus one per keyword of each schema converted (a schema on a cycle is converted once per path), and one per list of names in `dependencies`. With `includeAllResponses: false`, the responses left out are never converted.
- The `x-mcp`/`x-frontmcp` meta copied into a tool's `_meta` (see [Modern MCP fields](./modern-mcp-fields.md)), and the other values a tool takes from the spec: its title, `metadata`, and the objects in its `mapper`.
- With a client [`target`](./client-targets.md), the inlining of local `$ref`s: a definition is inlined once per `$ref` to it, and every value of the result counts.

Values from the spec are copied, never shared: dereferencing resolves `$ref`s inside examples and defaults too, so one value can expand like a schema can, and is copied whole at any depth (a shallower schema does not shrink it). A tool therefore shares no object with the document or with other tools. A reference back to an enclosing value (a cycle) is dropped, and a value nested more than 1,000 levels deep fails the tool.

A schema's specification extensions (`x-...`) are the exception: OpenAPI never reads their values, so a `$ref` in one is not a Reference Object, and the tool keeps it as the document wrote it. Stripe, for example, names the schemas an expandable field expands to in `x-expansionResources: { oneOf: [{ $ref: '#/components/schemas/customer' }] }`: the tool has those two `$ref`s, where it used to have the whole `customer` graph (millions of nodes, so the tool failed). The `$ref` is the text the dereferencer read, so it is relative to the file it was written in (not to the tool's schema), a reference to the document's own URI is in its local `#/...` form, and keywords written next to it are not kept. The one `$ref` that stays resolved is one to a boolean schema placed directly as an extension of a schema that was copied: for keywords beside a `$ref`, or by the Swagger 2.0 conversion. `getDocument()` still returns the dereferenced document, and the `x-mcp` / `x-frontmcp` meta of an operation is still resolved (see [Modern MCP fields](./modern-mcp-fields.md)).

For scale, at the default depth: every tool of the full GitHub REST spec generates within a budget of 22,232 nodes, and every tool of the vendored Discord spec within 19,225 — the largest schemas' JSON values, which cost more than any conversion — so the default keeps them whole. The budget was `100000` before the shallower cut existed, when a schema over it cost the tool; at `100000`, Stripe's expandable fields and Microsoft Graph's navigation properties made tools of up to 3 MB and 20 MB. At `25000` all 606 Stripe operations make a tool, 171 of them with a schema cut shallower, the largest 0.9 MB (the median stays about 140 KB), and Graph's largest is 5 MB. The text limit is far above these (Graph's descriptions average about 124 bytes a node): lower `maxSchemaDepth` to shrink every tool, lower `maxSchemaNodes` to cut only the largest ones shallower, raise it to keep them deeper, or pass `Infinity` to disable the budget.

### maxTotalSchemaNodes

`maxSchemaNodes` holds for one schema. A small document can name one large schema in thousands of operations, and each tool spells it out, so 100 KB can make gigabytes. `maxTotalSchemaNodes` holds for everything one `generateTools()` makes (or one `generateTool()`, `score()` or [`fromArazzo()`](./arazzo.md), the steps of all its workflows included). It is 10,000,000 by default, which takes up to 1.7 GB of memory. Without `secureDefaults` it is more for a long document, 6 for each character (counted without white space, with what several `$ref`s name counted once), and as many times more as you raise `maxSchemaNodes` over its default. `Infinity` turns it off. Past it, generation stops with a `SchemaError` (`fromArazzo()` with an `ArazzoError`) instead of leaving out one tool, as the next tools would fail too.

A limit bounds four things:

- **The schema nodes the tools hold**: input, output and stream item schemas, counted as `maxSchemaNodes` counts them. With `N` the limit, the tools hold at most `N`.
- **The work of making them.** A schema over `maxSchemaNodes` is tried at several depths, and what is thrown away takes as long as what is kept. All conversions, cuts and client target copies together may visit 6 × `N` nodes.
- **What the tools hold beside their schemas**: the `mapper`, which has an entry for each input and credential, the servers, security and extensions in the `metadata`, and `_meta`. Together with the schemas they may hold `N` values.
- **The text the tools hold**: descriptions, names and values in their schemas, titles, paths, server URLs, and [type declarations](./type-signatures.md), which repeat the descriptions. They may hold 50 × `N` characters (500 million by default; `JSON.stringify` cannot write more than about 536 million).

The last three never get smaller than for a limit of 3,000,000, so a small `maxTotalSchemaNodes` refuses what the tools hold and nothing else. A process with little memory can set such a limit: 3,000,000 takes up to 0.7 GB.

For scale: Stripe with 606 operations holds 4.5 million nodes, takes 16 million to make them, and holds 120 million characters (240 million with type declarations). GitHub holds 0.65 million nodes. An API whose schemas contain themselves (FHIR resources, filters with `AND` and `OR`) holds more for its size, as each tool fills `maxSchemaNodes`: about 20,000 nodes for each operation, so 500 operations reach the default limit. Filter its operations, or lower `maxSchemaNodes`, which cuts those schemas shallower. Microsoft Graph, with 18,000 operations in 34 million characters, holds 80 million: it fits the default limit (206 million) and not that of `secureDefaults`, where you filter its operations or raise the limit.

The limit of `secureDefaults` is as high as it is so that Stripe fits, and a document written to reach it can take up to half a minute and 1 GB of memory. If you load documents of people you do not know and none is as large as Stripe, set a lower one: `maxTotalSchemaNodes: 1_000_000` holds all of GitHub and stops such a document about ten times sooner.

### includeExamples

When `true`, OpenAPI **parameter-level** and **media-type-level** `example`/`examples` values are copied into the generated schemas as JSON Schema `examples` arrays. They override schema-level examples where both exist (matching OpenAPI precedence). The `examples` map wins over the singular `example`; `$ref` example entries are skipped. Of an Example Object, the data form is used: OpenAPI 3.2 `dataValue` when present, otherwise `value`; an example that has only `serializedValue` or `externalValue` is left out, since neither is data. A parameter defined with `content` takes its own `example`/`examples` first, then those of its media type. For flattened object bodies, object-valued media-type examples are distributed onto the matching properties (`example: { name: 'Ada' }` → `name.examples: ['Ada']`).

Note: **schema-level** `example` keywords are always normalized to `examples` arrays by `toJsonSchema()`, regardless of this option — this option only controls the additional parameter/media-type sources. For flattened object bodies, the examples of the body's schema and of its `allOf` members are distributed the same way, also without this option. Each property gets the first of these that has a value for it:

1. the examples of the media type (only with `includeExamples: true`);
2. the property's own examples;
3. those of the body's schema;
4. those of its `allOf` members, the last member first.

The examples of a body's schema and its `allOf` members are not distributed when they hold more than 1,000 values together. Each value counts against `maxSchemaNodes`, and those of the body's schema are the first to go: when the input schema is over the limit with them, the tool is made without them before it is cut to a smaller depth. This also holds for the examples of a body that is a single `body` input.

An example of a body or a parameter shows no value of a `readOnly` property, and one of a response no value of a `writeOnly` property. In a union (`anyOf`, `oneOf`), a value is left out when each variant that names its property marks it. In a hierarchy, where `Pet` is `oneOf: [Cat, Dog]` and `Cat` is `allOf: [Pet, ...]`, the marks of `Pet` and `Cat` count for a `Cat`. A mark in `Dog` can count too: when `tag` is marked in `Dog` only, the example of a `Cat` can lose its `tag`, although a `Cat` can have one.

The example of a whole body or response is read against the schema of the document. One inside it (the `example` of a property, or of the items of a list) is read against the schema the tool has, so a marked value stays in it where that schema ends: below `maxSchemaDepth`, and where a schema contains itself (the `manager` of a user, who is a user too). A mark below `patternProperties`, `then`, `else` or `dependentSchemas` is not read. With `dereference: false`, a mark behind a `$ref` in a schema is not read, so the values it marks stay in every example.

The steps to find these values are limited (by `maxSchemaNodes`). Where the examples and their schemas repeat or contain each other so much that the steps run out, the examples are left out, and the operation gets an `EXAMPLES_OMITTED` warning that names the schema. A schema that marks no property keeps them, unless it leads to more schemas than there are steps.

### inferAnnotations

When `true` (default), each tool gets MCP [tool annotations](./annotations.md) derived from HTTP method semantics (RFC 9110 safety/idempotency):

| Method                           | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
| -------------------------------- | -------------- | ----------------- | ---------------- | --------------- |
| GET, HEAD, OPTIONS, TRACE, QUERY | `true`         | `false`           | `true`           | `false`         |
| PUT, DELETE                      | `false`        | `true`            | `true`           | `false`         |
| POST, PATCH                      | `false`        | `true`            | `false`          | `false`         |
| Any other method (OpenAPI 3.2 `additionalOperations`, such as LINK) | `false` | `true` | `false` | `false` |

Extension overrides (`x-speakeasy-mcp`, `x-mcp`, `x-frontmcp`) are merged on top and still apply when inference is disabled. See [Annotations & Extensions](./annotations.md).

### maxToolNameLength

Tool names are always normalized to MCP's rules (`[A-Za-z0-9_.-]`, 1-128 chars) and capped at `maxToolNameLength` (default `64`, matching the strictest common client limits — Claude and Bedrock cap tool names at 64 characters). Names over the cap are truncated and given an 8-character hash suffix derived from the full original name, so truncated names stay unique and stable across regenerations. See [Naming Strategies](./naming-strategies.md).

### includeSecurityInInput

By default (`false`), security parameters appear **only** in the mapper with a `security` field. Frameworks resolve auth from environment variables, context, or vaults -- not from user input.

When set to `true`, security parameters are also added to the `inputSchema` as required string properties, allowing callers to pass auth values directly as tool inputs.

When set to a **string array**, only the named schemes appear in the `inputSchema` (the rest stay mapper-only): `includeSecurityInInput: ['ApiKeyAuth']`. All schemes are always present in the mapper regardless.

### includeAllResponses

When `true` (default), the output schema is an `anyOf` union of all response status codes (`anyOf`, as a result can match more than one response). Each variant includes an `x-status-code` annotation. `toSdkTool` gives the SDK the successes of such a union when each is a JSON object, and no output schema otherwise; set `false` to keep the output schemas of more tools ([Output Schemas in the MCP SDK](./response-schemas.md#output-schemas-in-the-mcp-sdk)).

When `false`, only the single preferred response is used. It is the first of these that finds a response with a schema (a success or redirect without one counts as accepting any value, and gives no `outputSchema`):

1. an explicit status code in `preferredStatusCodes`, in its order;
2. any explicit 2xx code;
3. a range key (`2XX`, any case in the document) covering a code in `preferredStatusCodes`, in its order, else the `2XX` range;
4. any explicit 3xx code, else the `3XX` range;
5. the first response with a schema (`default` only when nothing else has one).

An explicit code beats a range of its own class for 2xx (rule 2 precedes every range rule), for a code listed in `preferredStatusCodes` (rule 1), and for 3xx while no range covers a code of `preferredStatusCodes`: with responses `299` and `2XX` the answer is 299, although `2XX` covers the preferred 200. In the other classes a range covering a code of `preferredStatusCodes` wins (rule 3): with `499` and `4XX` and `preferredStatusCodes: [404]` the answer is `4XX`. A range key keeps its name in the output: `x-status-code` is `'2XX'` and `metadata.responseStatusRanges` lists it (`metadata.responseStatusCodes` holds only numbers). See [Response Schemas](./response-schemas.md#selection-priority).

A streamed response (OpenAPI 3.2 `itemSchema`) is not part of the union either way: it is reported in `metadata.responseStream`. The response is chosen by the same status code preference (ranges included; its `statusCode` is then `'2XX'`); within it, the stream's media type is the first one with `itemSchema` in document order, independent of the media type the output schema comes from. See [Response Schemas](./response-schemas.md#streaming-responses).

---

## NamingStrategy

Customize how parameter conflicts are resolved and how tools are named. See [Naming Strategies](./naming-strategies.md) for details.

```typescript
const tools = await generator.generateTools({
  namingStrategy: {
    conflictResolver: (paramName, location, index) => {
      return `${location.toUpperCase()}_${paramName}`;
    },
    toolNameGenerator: (path, method, operationId) => {
      return operationId ?? `${method}_${path.replace(/\//g, "_")}`;
    },
  },
});
```

---

**Related:** [Getting Started](./getting-started.md) | [SSRF Prevention](./ssrf-prevention.md) | [Naming Strategies](./naming-strategies.md)
