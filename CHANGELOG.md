## [2.13.2] - 2026-12-29

### Fixed
- **A document is read from a URL on Cloudflare Workers too** (#193). In a Worker built with Wrangler, loading one failed with `The options.lookup option is not implemented`, or with `https.request is not implemented yet` at an older compatibility date. It is read with `fetch` now, and so are the URLs its references lead to. `docs/ssrf-prevention.md` says what differs from Node there.

## [2.13.1] - 2026-12-29

### Fixed
- **References to other URLs are read in a browser too** (#189). Loading a document in several files failed there with `process is not defined`. It is read with `fetch` now. `docs/request-builder.md` says how to bundle the library for a browser.
- **The lookup of a checked address answers later, as `dns.lookup` does** (#186). When a document is loaded from a URL in Node, the library gives the connection the addresses that it checked. That lookup now calls back after its call has returned. The addresses and the checks are the same.

## [2.13.0] - 2026-12-28

### Changed
- **The library reads the references of an API over several files itself** (#180). `yaml` and `openapi-spec` are its only dependencies now.
  - The order of the keys in a file no longer changes the result, except in rare cases where references lead in circles.
  - More documents load: chains of more than 500 references, and schemas that contain themselves with keys beside the `$ref`. At most 1,000,000 values may be copied to merge keys beside a `$ref`.
  - The files a `$ref` leads to are read by `yaml`, as the first one is. A few rare texts read differently: `1e400` is a number, and an unknown tag (`!x`) is no error.
  - YAML aliases have no limit on their number (it was 2,000). What they may repeat is still limited.
- Needs `openapi-spec` 1.1.0. Its messages and JSON Pointers write every invisible character as an escape.
- **Limits by default.** No public description we test with, Microsoft Graph with its 17,919 tools among them, reaches one.
  - `maxTotalSchemaNodes` has a default for every run: 10,000,000 values, or 6 for each character of a longer document, and more when you raise `maxSchemaNodes`. It was unlimited without `secureDefaults`. An API whose schemas contain themselves (FHIR resources, filters with `AND` and `OR`) reaches it with about 500 operations: filter them, lower `maxSchemaNodes`, or set the option. The texts of the tools have a limit that follows from it. `Infinity` turns it off.
  - One schema of a tool may hold 400 characters of text for each node of `maxSchemaNodes`, and at least 10,000,000. A schema with more is cut shallower.
  - The operations of a document may share 500,000 values that are read again for each of them.
  - A YAML text may have one token for each 4 characters, and 500,000 more.
  - An object given to `fromJSON` or `fromArazzo` may repeat 50,000,000 characters of long texts.
  - The actions of an overlay may look at 200,000,000 values together, a list or map counted as five, and 20 more for each character of the document. An overlay with one action for each operation searches the document once.
  - A name in a query or form has at most 8,192 characters. What a request repeats (a name for each item of a list, the lines around each part of a multipart body) has at most 4,194,304.
- A load option of another type than documented (`allowedHosts: 'example.com'`, `followRedirects: 'no'`) is a `LoadError` that names it. `null` and `undefined` are the default.
- `fromFile` and a `$ref` to a file read regular files only, no pipe or device.
- `safeFetch` with a `fetchImpl` of your own applies `maxResponseBytes` and `timeoutMs` to the body, and returns a new `Response` with it.
- A name that an `$id` gives holds for the references of its own document. A document from the network reads no local file.
- Behind a `baseUrl` with a query, a parameter cannot add a second pair of a name it has (`RESERVED_NAME`).
- `'` in a query is written as `%27`, which `fetch` sends in any case.
- A cookie value is percent-encoded when a name behind a comma in it is that of a credential cookie, or when the credential is a whole `Cookie` header that is not in the input.
- `168.63.129.16`, the address of Azure's service for its virtual machines, is an internal address.
- An `apiKey` scheme that names a header the client or a proxy writes (`Host`, `Content-Length`, `X-Forwarded-*`, ...) is `UNSUPPORTED_SECURITY_SCHEME`. `Authorization`, `Cookie`, `Accept` and `Proxy-Authorization` are allowed.
- `SecurityResolver` takes a credential that is no string, number or boolean as missing or refuses it. `checkMissingSecurity` reports a `mutualTLS` scheme without a certificate and digest credentials without a `username`.
- A path key with a `.` or `..` segment behind an encoded slash is refused, as one with a plain slash is. `x-` keys of `paths` are extensions and make no tools.
- With `maxProperties`, a schema that lost properties accepts all that the document accepts: `oneOf` above it becomes `anyOf`, and a closing `additionalProperties` is left out.
- A tool named like a member of `Object.prototype` (`constructor`) gets a hash at its end. A `toolNameGenerator` that returns no text is a `GenerationError`.
- Icons of `x-mcp`: at most 32, `https:` or `data:image/`.
- `fromArazzo` refuses a `goto` to a step or workflow that does not exist, and takes `secureDefaults` and `refResolution` in `loadOptions`.
- Errors quote a part of long names, targets and URLs, and no input values. A failed request is told by its code (`ECONNREFUSED`), without the address. More than 100 failed operations are printed in one line.
- Generated TypeScript writes invisible characters as escapes, and gives a tool named `undefined` or `globalThis` a function name that compiles.

### Fixed
- Keys beside a `$ref` to a list in another file no longer turn the list into a map. A pointer into a list takes the number of a member only.
- With a client target, the `else` of one `allOf` member is no longer read with the `if` of another one, nor any other keyword that is read with one beside it.
- `null` as `clientCertificate` or `signatureGenerator` is none, in a choice of credentials too.
- An overlay filter reads the properties an object has of its own: `[?(@.constructor)]` matched every object.
- The public functions of `SchemaBuilder` and `applyClientTarget` throw a `SchemaError` for a schema that is nested too deeply or contains itself, not an error of the engine.
- `score()` warns about a document with more to read than its limit (`unread-schemas`), as `lint()` does.

## [2.12.2] - 2026-12-27

### Changed
- A document whose pointers go through more than 1,000,000 other `$ref`s together is refused: loading throws a `ParseError` whose `context.rule` is `too-complex`. It holds for a document that refers to no other.

### Fixed
- **A pointer that goes through another `$ref` leads to its schema** (#172). `#/components/schemas/Alias/properties/id`, where `Alias` is a `$ref` itself, became `{}`, with an `UNRESOLVED_REFERENCE` warning. Some bundlers write such pointers when several files share one. At each step a key beside the `$ref` counts first, and then what the `$ref` leads to. It works through several aliases and in a schema with its own `$id`; from OpenAPI 3.1 on, also when the alias has other keywords beside its `$ref`. A pointer that leads in a circle still becomes `{}`, with the warning. `dereference: false` and a `$ref` that names the document by its own URI work as before.
- **Reading the keys beside a `$ref` counts towards the limit on references** (#176). In a document with a `$ref` to another one, thousands of keys beside a `$ref` could keep loading busy for seconds before it was refused as `too-complex`: about 8 seconds for 36 KB. It is now refused in well under a second.

## [2.12.1] - 2026-12-27

### Changed
- **A `title`, `summary` or `description` beside a `$ref` takes the place of the target's text, in that place only**, in OpenAPI 3.1 and later (#158). It was dropped. When a `$ref` leads to another one, the text nearest to the place counts. It counts beside a `$ref` to a parameter, a request body or a response too. OpenAPI 3.0 and Swagger 2.0 ignore what stands beside a `$ref`, as before, and the hint of `score()` says so.
- In a document that refers to no other, what a `$ref` leads to is put in its place, not a copy of it. In `getDocument()`, a component and every plain `$ref` to it are one object, so a change of one is a change of all. A schema that contains itself where it stands is described once, as a component is, and findings that name how many places they concern count each place once.
- A scope that is no text is read by the names it holds, with a warning: `- read: Read pets` in YAML is the scope `read`.
- **Limits for documents, far above what real APIs hold:**
  - The lists, maps by names and texts that the `$ref`s of a document repeat (`required: { $ref: '#/x-names' }`) may have 500,000 entries together after the first use of each, where ten characters of a text are one entry. Past it, loading throws a `ParseError` whose `context.rule` is `too-complex`. Public APIs come to 4,785 at most. A schema, a parameter or another component can be referred to as often as you like.
  - An object that several places of a Swagger 2.0 document share, such as one path item under many paths, counts towards the 1,000,000 entries of a conversion each time it is read again (`openapi-spec` 1.0.1). A small document could take seconds and a gigabyte of memory.
  - A YAML file with merge keys that a document refers to may have 2,000,000 characters. All YAML files with `<<` in them, also in a comment, may have 10,000,000 together.
  - An `$id` of more than 1,000 characters is left out of a tool.
  - A URI that names a host of more than 253 characters is read as no URI, since no host name is longer. A `$ref` or `$id` with one is refused when other documents may be read.
- Of the mistakes in a YAML text only the first is kept. It is the one that was reported before, with the same words.
- The error about a `$ref` that cannot be read shows `***` for a reference that holds more than 16 user names.

### Fixed
- **A document that `swagger-cli bundle` makes of several files loads, and gives the tools of its files** (#164). In a document that refers to no other, the pointer of a `$ref` is percent-decoded (`#/paths/~1orders~1%7BorderId%7D/get/parameters`), and a name that only looks encoded (`"My%20Pet"`) is still found as it is written. A `$ref` to a list, a text or a number becomes that value. It became an object. A pointer that goes through another `$ref` (`#/components/schemas/Alias/properties/id`, where `Alias` is a `$ref` itself) still becomes `{}`, with an `UNRESOLVED_REFERENCE` warning.
- **YAML merge keys (`<<: *base`) are read in every document, and in the YAML files that a `$ref` leads to** (#166). They were read only in a document that starts with `%YAML 1.1`. In any other the map was a field called `<<`: the tool had an input of that name, and the shared fields were missing. A `<<` that is neither a map nor a list of maps is an error now, with its line and column; a quoted `"<<"` is an ordinary field.
- **An example in which a `$ref` names the `$id` of an object, as .NET writes it, stays as it is written** (#167). `{ "$ref": "1" }` was taken for the file `1`, and the load failed. In OpenAPI 3.1 the example held itself.
- A `properties` or `$defs` that is a `$ref` no longer gives a warning when the tool is right.
- A response `description` that is no text (`2024` in YAML) is read as absent, with one warning for the response, also in `validate()`. It went into the output schema of the tool as it was, and a strict client refuses such a tool.
- A parameter's `style`, `explode` or `allowReserved` that is a map or a list is read as absent, with a warning. It was copied into the tool.

## [2.12.0] - 2026-12-26

### Added
- `generator.score(options)`: how well an agent can use the tools a document makes, from 0 to 100, with what each issue costs and what to fix first. It judges the tools `generateTools(options)` makes, in four categories (discovery, inputs, outputs, size), and gives at most 50 for an invalid document. It calls no model and no API, and runs in Node, a browser or a worker. New exports: `SCORE_WEIGHTS`, `SCORE_RUBRIC_VERSION` and the types of the report. See `docs/score.md`; `examples/score` is a script that can fail a CI job below a minimum score.
- `compareScores(before, after)` compares two reports of `generator.score()`: the issues that are new, solved and still open, and the operations only one of them has, so a CI job can refuse new issues without asking for the old ones to be fixed. An operation is found again under a new `operationId` or API version. New types: `ScoreChanges` and `ScoreChange`. `examples/score/changes.mjs` compares two versions of a document.
- `lint()` warns `unread-schemas` when a document has more to read than its limit: the warning says how many operations were linted without their parameters and schemas, and names the first.
- `RequestBuildError.code` (type `RequestBuildErrorCode`) says which kind of refusal an error is, such as `MISSING_PARAMETER` or `UNSUPPORTED_FILE`, so a program need not read the message. Both entry points export the type.
- `ServerInfo.fromBaseUrl`, an optional field: `true` in a tool whose URL is a `LoadOptions.baseUrl` with a query, so `buildHttpRequest` takes the URL as yours. Only the generator sets it.
- A list in `application/jsonl`, `application/x-ndjson` or `application/json-seq` is sent as one JSON text per item. It was one JSON array.
- A list of objects in a form without an Encoding Object is sent as one pair per item, each its JSON text, the default of the specification. It was refused.
- `mcp-from-openapi/request`, an entry point without Node modules for browsers and workers: `buildHttpRequest`, `toSdkTool`, `RequestBuildError`, `OpenAPIToolError` and their types, for `import` and `require`. A bundler needs no settings for it. Take `RequestBuildError` from the entry point `buildHttpRequest` comes from: each has a class of its own.
- Diagnostic codes:
  - `RECURSIVE_SCHEMA`, an `info` in `getDiagnostics()`: a schema contains itself (a category with a list of categories). The document is correct, so `validate()` does not list it. The tool describes the schema once and accepts any value where it comes again, as before; the message names both places. Once for each such schema, at most 100.
  - `INVALID_SERVER_URL`, a warning of `validate()` and `getDiagnostics()`: a server URL has a query or a fragment, which OpenAPI does not allow. The path of an operation belongs at the end of the URL, where it would be a part of the query or fragment, so give a `baseUrl` without one. With `LoadOptions.baseUrl` there is no warning, as no request uses the document's servers.
  - `PATH_FRAGMENT_IGNORED`, a warning of both too: the key of a path has a fragment (`/bucket#acl`), which a request does not send.
- `INVALID_FIELD_TYPE` is also a warning for a `requestBody`, or the `content` of one, that is not an object. The tool takes no body input, as before.

### Changed
- **A document whose operations share more than 500,000 values is refused**, because reading them again for each operation could take minutes: a path item, a request body or a response that many `$ref`s name, or long `servers` and `security` of the document. `generateTools()`, `score()` and `validate()` throw a `ParseError` with `context.maxRepeatedValues`, and `fromArazzo` names the source and the step. Where you raise `maxSchemaNodes`, as much of a value counts as that lets each tool copy. Real documents share far less.
- **More tools have an output schema at the MCP server, and such a tool must return `structuredContent`.** `toSdkTool` passed on no output schema for an operation that describes an error beside its success, which is most operations with the default options. It now passes on the schema of the success, or the `anyOf` of several. A handler that returns only text fails for these tools, after the request was sent. Return `structuredContent` as the README example does, or take the schemas out: `const [name, { outputSchema, ...config }] = toSdkTool(tool)`. To keep only the output schemas of a single response, as in 2.11.3: `if (tool.outputSchema?.type !== 'object') delete config.outputSchema`.
- **For these tools, an answer the API's own description does not allow is an error result now**, although the request succeeded: `null` for a `nullable: true` beside a `$ref`, an object that fits two schemas of a `oneOf`, a `date-time` without a time zone, an empty string with `format: uri`, a field more than `additionalProperties: false` allows. If your API answers like that, take the output schemas out with the line above.
- `McpServer` of SDK v1 with `z.fromJSONSchema` as the wrapper cannot use an output schema with `anyOf`, `oneOf` or `allOf` at its root and turns every success into an error. Operations with several successes now have such a schema: take the output schemas out there, or use the low-level `Server`.
- **`tool.outputSchema` no longer leaves out some successes and redirects, whose answers a client then refused.** A response with `content: {}` is `null`, like one without `content`. A success or redirect that is a `$ref` that was not read (`dereference: false`, or a document `refResolution` refuses), and a redirect whose media type has no schema, is a variant that accepts any value. `metadata.responseStatusCodes` lists them too, also with a client `target`; an operation that describes one object beside such a success or redirect has no output schema at the MCP server any more.
- The `toSdkTool` example sends `Accept: application/json, */*;q=0.8`, because the output schema describes the JSON answer. Copy the line into your handler if your API also offers XML.
- `toSdkTool` still passes on no output schema for several responses when a right answer could be refused (a success that is not always a JSON object, a described redirect, a `HEAD` request, a streamed response), when the schema is longer than 40,000 characters of JSON, or when a `$ref`, an `$id`, an anchor, `prefixItems` beside `items` or `minContains: 0` is in it.
- `@apidevtools/json-schema-ref-parser` is exactly `16.1.4` now (it was `^16.0.2`), because the limits for references wrap one of its methods.
- `$async`, a keyword only the validator Ajv knows, is left out of every schema of a tool. A client of SDK v1 refused the whole tool list over it when an operation has several successes.
- **A server URL of the document with a query is refused** (`INVALID_BASE_URL`), because the path became a part of it. OpenAPI 3.2 forbids such a server URL; pass a `baseUrl`. A `baseUrl` with a query, such as `https://proxy.example.com/?url=`, works as before, in the request and in `LoadOptions`, but a name the input chooses cannot be one of its names. A fragment is refused in both: the path behind it was never sent.
- **A `Blob`, a `Uint8Array` or other bytes inside a value that is written as JSON are refused** (`UNSUPPORTED_FILE`). They were sent as `{}` or as a map of numbers. A `Blob` and bytes in a query, path, header or cookie parameter, or in a field of a urlencoded form, are refused too. Bytes that are the whole body of a type such as `application/octet-stream` are sent as they are, also when the document does not mark them binary. A Node `Buffer` inside a JSON value is written as before, as what its `toJSON` gives: `{"type":"Buffer","data":[...]}`.
- A server URL or `baseUrl` without a host (`https://`) is refused (`INVALID_BASE_URL`): a request needs a host.
- **A tool made by an earlier version with a `LoadOptions.baseUrl` that has a query, and kept as JSON, is refused** (`INVALID_BASE_URL`). Make the tool again, or pass `baseUrl` to `buildHttpRequest`.
- A query in a path key beside a whole query of one value, such as JSON, is refused (`WHOLE_QUERY_CONFLICT`).
- An empty value, `.` or `..` before the `?` or `#` of a path key (`/files/{name}?raw=1`) is refused (`INVALID_PATH`), as it was for `/files/{name}`. So is an empty value before a `;` of the path key (`/files/{name};v=1`), or before a value in style matrix.
- `null` for a required JSON `content` parameter is sent as `null`. It counted as missing.
- **A text in `application/json; charset=utf-8`, `application/*` or `application/*+json` is quoted**, as in `application/json`. JSON text you wrote yourself is quoted a second time: pass the value instead of its JSON text, or replace `body` in the request.
- A form as the `content` of a cookie is percent-encoded as a whole: `c=a%3D1%26b%3Dx`. It was `c=a=1&b=x`.
- A name in an exploded object is refused (`RESERVED_NAME`) when many servers read it as the name of another parameter: `user_id` beside `user.id`, `page.size` beside `page_size`. So is a name that stands in the query of the path key.
- Names are compared the same way for mappers written by hand as for generated ones.
- **A name that the request body lists in `required` and does not describe in `properties` is a required input now**, which accepts any value (in a form any but `null` and an empty list, which a form cannot say). It was dropped, so an API that checks its input refused the call. A call without it is refused now, by the client or by `buildHttpRequest`. In an optional body it is an optional input. **When a parameter has the same name, its input is renamed**: `q` becomes `queryQ` and `bodyQ`, as for a described property. When the body allows no other property (`additionalProperties: false`), it is no input and `getDiagnostics()` says so (`PARAMETER_IGNORED`).
- `getDiagnostics()` is no longer empty for a correct document whose schemas contain themselves (`RECURSIVE_SCHEMA`, an `info`). A check that expects an empty list has to leave out the infos.
- **In Swagger 2.0, an operation whose `parameters`, or those of its path item, are not a list makes no tool, as in OpenAPI 3.x.** With `validate: false` it made a tool without these inputs. `INVALID_FIELD_TYPE` in `getDiagnostics()` names the place in the document. `validate()` refused such a document already. `null`, `0`, `false`, `''` and `{}` hold nothing and are read as absent.
- **`tags` of another type are read as the names they hold, with the default options too**, so `excludeTags`, `includeTags`, `filterFn` and `dottedNaming()` see them: a text, a number or a boolean is one tag (`tags: internal`), a text with commas is its parts and the whole (`tags: internal, beta`), a map is its texts and keys (`{ internal: null }`, `{ name: internal }`). `metadata.tags` is a list of text, or absent: it was `null` for an empty `tags:` in YAML. A `filterFn` with `op.tags?.includes('internal')`, which searched the text, no longer finds a part of `internal beta` or `internal-only`.
- **An operation with a Security Requirement whose scopes cannot be read (`{ login: { read: true } }`) makes no tool, with the default options too, whatever other requirements it has**, `{}` included. Earlier releases made the tool, with such scopes copied into `metadata.security` as they were. In the document's own `security`, such a requirement takes the tools of every operation that relies on it. `INVALID_SECURITY_REQUIREMENT` in `getDiagnostics()` names the operation and the place, and `fromArazzo()` reports an error for a workflow with a step that uses such an operation. `true`, `null`, `0`, `false`, `''` and `{}` name no scope: the tool asks for the credential without scopes. A requirement that names a scheme the document does not define is dropped, as before.
- **`generateTools()` prints one `console.warn` line for each operation that makes no tool, whatever the reason.** Before, an operation left out on purpose (a parameter or a body that is a reference that was not read, a parameter in a location no request has, Security Requirements that cannot be satisfied) had its reason in `getDiagnostics()` only. The reason in the line is escaped and cut at 2,048 characters now, as it is in the diagnostic.
- With `validate: false`, an operation that was lost over such a field makes a tool now. The tool can take a name another one had: `POST /b` with `operationId: 2024` is `post_b`, and an operation whose `operationId` is `post_b` and whose path sorts after `/b` gets a suffix. If you keep approved or cached tool names, compare `metadata.method` and `metadata.path` after the update. `excludeOperations` matches an `operationId` that is a number or a boolean by its text or value (`'2024'`, `'007'`, `'true'`), and `filterFn` receives its text; `includeOperations` does not match it.
- `filterFn` and `toolNameGenerator` receive `operationId`, `summary`, `description`, `parameters`, `tags` and each response as generation reads them; other fields arrive as the document has them.
- **A name the input chooses is refused (`RESERVED_NAME`) in more spellings**: a credential's name in brackets (`[api_key]`, `api_key]`), and a part of another parameter's name, or more than it (`filter` or `filter[owner][x]` beside `filter[owner]`). It was sent beside the credential or the parameter.
- **An object for a parameter or an exploded form field whose input schema takes none (`type: string`) is refused** (`UNSUPPORTED_VALUE`). Its properties were sent as parameters or fields of their own.
- A path key is checked, filtered and sent as a URL parser reads it: without tabs, line breaks and the spaces at its end. `/pets ` with an input `q` is sent as `/pets?q=a`; it was `/pets ?q=a`.
- **`excludePaths` also leaves out a path key whose part before its query and fragment matches**: `/admin` leaves out `/admin?all=1` and `/admin#x`. It kept them. `includePaths` compares the whole key, as before.
- **Limits for documents, far above what real APIs hold:**
  - Replacing the references to other documents may copy at most 1,000,000 values more than the documents hold, merging the keys beside a `$ref` at most 2,000,000, and a `$ref` or `$id` may have an address of at most 14,000 characters with the keys above it. Past it, loading throws a `ParseError` whose `context.rule` is `too-complex`.
  - `maxTotalSchemaNodes`, unlimited by default and 10,000,000 with `secureDefaults`, also bounds the work of a run and the text its tools hold, and `fromArazzo()` keeps to it. `docs/configuration.md` says how much a large API needs.
  - The updates of an overlay add at most 2,000,000 values together (`OverlayError`).
  - The defaults of server variables make a URL of at most 65,536 characters (`INVALID_BASE_URL`).
  - A YAML text nests at most 500 levels (real descriptions have up to 23), has at most 1,000 blank lines in a row, also at its end, and 256 characters in the prefix of a `%TAG`. Its aliases repeat at most 10,000,000 characters and its merge keys at most 500,000 values. Tens of thousands of comment lines right behind deeply nested values are refused. An anchor may be used more than 100 times now.
- The `timeout` of a request for a document also covers the name lookup before it.
- A type declaration too long for one string throws a `SchemaError` that says what to do. It was a `RangeError`.
- The README and the examples send requests with `redirect: 'manual'`. A redirect can lead to another host, and `fetch` keeps a credential in a header such as `X-API-Key`. Copy the line into your handler.

### Fixed
- A credential that is a whole `Cookie` header is sent together with the cookie parameters: `Cookie: s=1; theme=dark`. The parameters took its place.
- YAML maps of many keys and long lists of security alternatives are read in linear time.
- A YAML `!!omap` is read as a list of its pairs. It was an empty object.
- A list, a map or a date as a YAML key is its text, as it stands in the document: `{[a]: 1}` has the key `[a]`. It was `[ a ]`, and a date depended on the time zone.
- An error about a reference no longer shows the query of the document's URL or a folder above the working directory, and no error message holds a line break, a terminal escape or an invisible character of the document or the input.
- A security scheme that no operation uses and whose name is not text no longer costs every tool.
- A large `x-speakeasy-mcp` that many paths share is no longer copied for each tool, which made such a document slow.
- `estimateToolTokens` no longer throws for a tool too long to write as one string.
- A query in a path key (`/feed?format=json`) is sent before the inputs, which follow with `&`. They followed a second `?`. A parameter or a credential of the same name takes the place of the pair when it has a value. A fragment (`/bucket#acl`) is not sent; the inputs stood behind it.
- A path key with a segment that starts with a parameter of its own, `/files/%3Bv={id}` or `/files/.;v={id}`, is filled as it is written, as `/files/;v={id}` was. It was refused for every value.
- The name that style matrix writes into a path is percent-encoded: a parameter called `a$&b` gives `;a%24%26b=v`. It was written as it is.
- A `%` in a path key that begins no escape (`/sale/100%`) is sent as `%25`.
- A default of a server variable that holds `$&` or `$1` is put into the URL as it is written.
- A form body whose media type has parameters (`application/x-www-form-urlencoded; charset=utf-8`, `multipart/form-data; boundary=x`) is sent as a form. It was JSON text.
- A `spaceDelimited` or `pipeDelimited` object is joined with its delimiter: `o=a%201%20b%202`, `o=a%7C1%7Cb%7C2`. It was joined with commas.
- A body whose media type is a range (`*/*`, `application/*+json`) is sent with the type the value is written in, such as `application/json`. The range itself was the `content-type`. A file is sent in its own type, and a text in a range of files (`image/*`) as it is, in `application/octet-stream`.
- An error about the base URL no longer shows a user name and a password in it, and neither do the errors of `fromURL` (`LoadError`, `SsrfError`), in the message and in `context.url`. The errors of `fromURL` and of a bad `LoadOptions.documentUri` show `?...` for the query of the URL. The status text of a server's answer is escaped and cut at 256 characters in the message of a `LoadError`.
- A cookie value with a space, `;`, `"`, `\` or a character above U+00FF is percent-encoded with the default style. It was refused. A value the header can carry is sent as before, a `%` in it included.
- `validate()` finds a mistake in a component that a `$ref` within the document leads to, as `generateTools()` does ([#147](https://github.com/agentfront/mcp-from-openapi/issues/147)). It called a document valid whose path parameter in `components.parameters` is not `required: true`, and generation refused it. Both give the same errors now, one for each use of the component. Generation refuses exactly what it refused before, and with `dereference: false` nothing changes. `validate()` takes longer for a document with references, which it reads now; after `generateTools()` it reuses the document that was read.
- With `dereference: false`, a media type that is a reference (OpenAPI 3.2) is read when it stays in the document: the tool has the inputs of the body and the output schema it lacked. One that cannot be read is reported (`UNRESOLVED_REFERENCE`).
- An error of `validate()` about `servers`, or an entry of it, that is a text no longer shows the text, which can hold a password: `servers must be an array, found a string`.
- A field that has another type than the specification gives it no longer fails the tool with a JavaScript error ([#144](https://github.com/agentfront/mcp-from-openapi/issues/144)). With `validate: false`, `operationId: 2024` (a number in YAML) lost its tool with `raw.replace is not a function`; the tool is now named after its method and path, and `metadata.operationId` is left out. A response that is `null` is one without content. Each is an `INVALID_FIELD_TYPE` warning in `getDiagnostics()` with the field's place.
- `parameters` of an operation or a path item that are not a list still make no tool, because it would ask for less than the document says, and an `INVALID_FIELD_TYPE` warning now says so. `0`, `false`, `''` and `{}` hold nothing and are read as absent.
- Two such mistakes also lost the tool with the default options, because `validate()` does not check them. The scopes of a Security Requirement written as text (`security: [{ login: read }]`) are one scope now. An `http` security scheme whose `scheme` is not text still makes no tool, because it would be a guess at how to sign in, and `INVALID_SECURITY_REQUIREMENT` now names the place. `null`, `0`, `false` and `''` are read as absent, which is `bearer`, as before.
- `dottedNaming()` no longer fails on a tag that is not text, and `tags: pets` gives the namespace `pets`, not `p`.
- `paths` that is not an object gives a warning instead of an empty tool list without a reason (OpenAPI 3.x).
- A step of `fromArazzo` finds an operation whose path item is a `$ref` within the document: to a component, to another path or through several references. Before, it was found only when the generator had made its tools first. When such a reference leads nowhere or round in a circle, the error names the path and the reason. An `operationId` that several operations of one source have is refused with a list of them.

## [2.11.3] - 2026-12-25

### Added
- Diagnostic codes, all warnings: `INVALID_SCHEMA` (a keyword with a value a schema validator refuses, left out of the tool), `INVALID_FIELD_TYPE` (a `summary` or `description` that is not text, read as absent), `OVERLAY_TARGET_UNMATCHED` (an overlay action whose target matches nothing) and `EXAMPLES_OMITTED` (examples left out because finding their `readOnly` or `writeOnly` values takes too many steps). `UNRESOLVED_REFERENCE` now also names a `$ref` within the document that finds nothing.

### Changed
- A path value that is `..;v=1`, or that has another dot segment before a `;`, is refused like `..`. So is one that starts with a `;`, except in matrix style.
- `x-mcp-header` is set only where the MCP specification allows it: for a header of the type `string`, `integer` or `boolean` that takes no credential. `mapper.key` has the header's name in every case.
- An optional request body that accepts only `{}` is no input any more.
- `metadata.responseHints` describes the success responses only, with and without a target. It and `lint()` know more names of paging parameters, such as `pageToken`, `$top` and `page[size]`, and `lint()` warns `unpaginated-list` only where a list is returned.
- Examples of a schema reach the inputs. They count against an explicit `maxTotalSchemaNodes`. An example shows no `readOnly` value in an input and no `writeOnly` value in an output.
- With `dereference: false`, an operation makes no tool when its body, a parameter or its only security scheme is a reference that cannot be read. `getDiagnostics()` names it.
- With `dereference: true`, the default, the schemas of a tool have no `$id`, `$anchor`, `$dynamicAnchor` and `$schema`, unless a reference left in them needs the name.

### Fixed
- The `description` of a request body reaches the tool, and an example of a JSON object body reaches the inputs of its properties.
- With `dereference: false`, parameters, bodies, responses and security schemes from `components` are read. A `$ref` parameter was an input named `undefined`, and a `$ref` body was lost.
- With a client target, a tool whose success has no body no longer has the output schema of its error. `outputSchema` accepts any value and lists the responses in `x-variants`, or is `null` for `gemini`, and `toSdkTool()` leaves it out.
- A mistake in a schema (`type: int`, `enum: []`) costs its keyword, not the tool or the whole tool list. An empty schema (`name:` in YAML) accepts any value, and a `summary` or `description` that is not text is read as absent. `validate()` and `getDiagnostics()` name each mistake and its place. An operation that made no tool because of such a mistake makes one now.
- A `pattern` that only the `u` flag of JSON Schema refuses (`\d{3}\-\d{4}`, `[\w-.]`, `^{a}$`) is written so that it compiles and means the same. One that cannot be, or that means something else in another language (`\Z`, `a{,3}`), is left out with an `INVALID_SCHEMA` warning.
- A component with an `$id` or `$anchor` can be used twice in one tool, and a `$ref` to an `$anchor`, or within a schema with its own `$id`, finds its schema (OpenAPI 3.1 and 3.2). The input was an empty schema.
- A body whose `properties` is a list is one input, `body`. It was the inputs `0`, `1` and so on.
- The SDK example in the README returns `structuredContent` and marks a failed call with `isError`.

## [2.11.2] - 2026-12-24

### Changed
- A request body whose media type has no `schema` (`image/png: {}`, `application/json: {}`) is one input, `body`, required when the request body is: bytes for a binary type, any value for JSON, an object for a form, a string for text and XML. The tool had no body input before. Next to a parameter called `body` the two inputs are `queryBody` (`pathBody`, `headerBody`) and `bodyBody`. A media type with a schema is used before one without. `GET` and `HEAD` operations are read as before.
- A success response without a `schema` accepts any value in the output schema, which described only the other responses before. A tool whose only described response was `default` has no `outputSchema` now.

### Fixed
- The comma that joins a list or an object in a query (`style: form`, `explode: false`) is sent raw, and a comma inside an item is `%2C`: `['a,b', 'c']` is `ids=a%2Cb,c`. It was `ids=a%2Cb%2Cc`, and `ids=a,b,c` with `allowReserved: true`.
- The brackets in a query name are percent-encoded: `f%5Ba%5D=1`, not `f[a]=1`. This holds for `deepObject` and for names such as `ids[]`.
- A list in a `multipart/form-data` body without an Encoding Object is one part per item, so files in a list are sent. It was one part with the JSON text of the list. An empty list has no part, and a `null` item is the text `null`.
- An object in a `multipart/form-data` body without an Encoding Object is a part with `Content-Type: application/json`. The body is then a `Blob` instead of a `FormData`: send `request.headers['content-type']`, which has its boundary.
- A JSON media type with parameters or a `+json` suffix (`application/json; charset=utf-8`, `application/vnd.api+json`) is chosen before XML, for a request body and for a parameter whose `content` lists several media types. The inputs are those of the JSON type.

## [2.11.1] - 2026-12-23

### Added
- `buildHttpRequest` option `allowPathSlashes`: a `/` in a path parameter's value is sent as `%2F`, for an API whose ids contain one (`group/project`, `@scope/name`). A `\`, and an empty, `.` or `..` segment, are refused with it too.

### Changed
- A path parameter's value that contains `/` or `\` is a `RequestBuildError` that names the parameter; it was sent as `%2F` or `%5C`. This holds for every path style, for list items, property names and values, and for a parameter defined with `content`.
- A path parameter with `content: application/json` cannot carry a `"`, a `\` or a control character inside a string, because JSON writes them with a `\`.

## [2.11.0] - 2026-11-25

### Changed
- The spec layer (the `OAS20`/`OAS30`/`OAS31`/`OAS32` types, version detection and profiles, the operation walker, the Swagger 2.0 converter) comes from the `openapi-spec` package (`^1.0.0`), a new runtime dependency. The library exports the same names with the same types and reads documents as before.

### Security
- The Swagger 2.0 converter groups its findings in one linear pass (from `openapi-spec` 1.0.0; CodeQL `js/polynomial-redos`).

## [2.10.0] - 2026-11-18

### Added
- OpenAPI 3.2: `query` and `additionalOperations`, `in: querystring`, `style: cookie`, parameters defined with `content`, streamed responses (`itemSchema`, `metadata.responseStream`), server `name`, `$self`, security schemes named by URI.
- Swagger 2.0: converted to OpenAPI 3.0 (`upgradeSwagger2`) and generated through the same pipeline; validated as written.
- Version-aware validation and operation discovery (`detectSpecVersion`, `resolveOperationLayout`, `listOperations`, `getOperation`).
- Own OpenAPI types per version: `OAS20`, `OAS30`, `OAS31`, `OAS32`, `WithExtensions`.
- Multi-file documents: relative `$ref`s resolve against the retrieval URI (`fromURL`, `fromFile`, `LoadOptions.documentUri`); references to the document's own URI resolve locally.
- Encoding Objects applied per field in form and multipart bodies; boolean schemas; response status ranges (`metadata.responseStatusRanges`).
- `getDiagnostics()` with `DIAGNOSTIC_CODES` for every construct the generator skips or ignores.
- Security requirement alternatives kept as a choice (`metadata.securityAlternatives`, `security.alternatives`).
- Release flow: Prepare Release opens a reviewed release pull request; Publish Release publishes through npm trusted publishing.

### Changed
- `validate()` checks the field types generation reads and the names of header and cookie parameters.
- An operation whose security requirements cannot be satisfied makes no tool (`UNSATISFIABLE_SECURITY`).
- `readOnly` properties are left out of inputs and `writeOnly` ones out of outputs.
- Header parameters the HTTP client, a credential or a proxy sets are not inputs (`PARAMETER_IGNORED`).
- Several responses join with `anyOf`; a response key that is not a status code or range is ignored (`INVALID_RESPONSE_KEY`).
- In OpenAPI 3.1 and later a schema `$ref` applies together with the keywords beside it.
- An object body whose `additionalProperties` or `unevaluatedProperties` is not `false` is one `body` input.
- Path-level `servers` are honoured.
- `allowedHosts` matches hosts exactly.
- Default `maxSchemaNodes` is 25,000 (was 100,000); a schema over it is cut shallower (`SCHEMA_DEPTH_REDUCED`).
- `$ref`s inside a schema's `x-` extensions are kept as written.

### Fixed
- A depth cut or a cycle never makes a schema refuse a value the document accepts.
- Flattened `allOf` bodies keep every member's constraints.
- A required body with no required property is sent as an empty body.
- A path parameter the path template does not name is left out with a diagnostic.
- An unreadable reference is located in OpenAPI 3.1 documents.
- Document keys are never read or written through the prototype; `buildHttpRequest` fails only with `RequestBuildError`.

### Security
- `blockedHosts` matches an address in any spelling (IPv4-mapped, NAT64, 6to4, decimal, Unicode names).
- External `$ref` fetching is bounded in documents, bytes, concurrency and time; local file references read only regular files up to 10 MiB.
- The pinned HTTP transport settles on every response a server can send.
- YAML alias graphs and shared objects that would expand without bound are refused; schema conversion has per-tool and per-run node budgets.
- Built request paths keep the resource their template names and start with exactly one slash.
- Parameters and input-chosen names can no longer add or replace a credential.
- Reference errors no longer reveal internal addresses, the working directory or URL credentials; document text is escaped in messages.
- Path globs, validation, lint, Arazzo and overlay processing run in linear time.

## [2.9.3] - 2026-11-12

### Fixed
- Addressed stack overflow risks when processing `$ref` chains of any length.
- Implemented stricter prototype key checks to prevent pollution.
- Improved schema node budget counting for inlining and mapper value calculations.
- Resolved schema handling to avoid circular references causing application crashes.

## [2.9.2] - 2026-11-12

### Fixed
- Restored v2.9.1's allOf nesting limit.
- Charged every conversion visit against maxSchemaNodes.
- Budgeted only emitted work, using cheaper cycle analysis.
- Bounded generateTools work on schemas that reuse a $ref.

## [2.9.1] - 2026-10-20

### Security
- Resolved security alerts related to `@istanbuljs/load-nyc-config/js-yaml`.

## [2.9.0] - 2026-10-20

### Changed
- Improved hostname normalization for $ref resolution.
- Updated internal IP blocking for IPv6 flows.

### Fixed
- Fixed SSRF vulnerability by adjusting IPv6 prefix blocking.
- Ensured spec credentials retain original origin during redirects.

### Security
- Enhanced SSRF protection in hostname handling.
- Adjusted SSRF prevention mechanisms to handle spec credentials more securely.

## [2.8.0] - 2026-09-26

### Added
- Improved HTTP Request handling for Blobs.

### Changed
- Node version requirement updated to >= 22.19.
- Updated `@apidevtools/json-schema-ref-parser` to v16.0.2.

### Security
- Prevent SSRF by ensuring each HTTP request opens a fresh socket.

### Fixed
- Never reuse pooled keep-alive sockets in the pinned transport.

## [2.7.0] - 2026-08-13

### Added
- New Arazzo 1.0 workflows conversion to MCP tools.
- TypeScript call signatures emission via `emitTypeSignatures`.
- Added `_meta`, tool icons, and security elicitation descriptors.
- Added `dottedNaming` preset for CodeCall-bindable tool names.

### Fixed
- Resolved local parameter refs and stabilized schema validation.
- Skipped reference-object parameters in validation and coverage checks.
- Omitted non-object output schemas from SDK configurations.

### Security
- Mitigated dependency vulnerabilities and addressed CodeQL alerts.

## [2.6.1] - 2026-08-12

### Added
- Overlay application at load time with support for JSONPath.
- Agent-readiness linting for improving spec-quality and tool accuracy.
- Pagination parameter detection and unbounded-array metadata hints.
- Token estimation and tool-set budget reporting.
- Trimming options: `maxProperties`, `maxDescriptionLength`, and `stripExamples`.

### Fixed
- Path template regex adjusted to prevent polynomial backtracking.
- CodeQL alerts on polynomial trims and digest backslash escaping resolved.

### Security
- Security enhancements addressing CodeQL findings.

## [2.6.0] - 2026-08-11

See the [release notes](https://github.com/agentfront/mcp-from-openapi/releases/tag/v2.6.0).

## [2.5.1] - 2026-07-21

### Added

- Introduced IP connection pinning feature using a custom `lookup` in Node.js environments, which ensures the socket connects to the validated IP, closing DNS-rebinding vulnerabilities.
- Implemented manual redirect handling to re-validate each redirect, preventing automatic follow-through to potentially unsafe internal addresses.
- Added a cap on response body size for the Node.js transport, defaulting to 10 MiB.

### Changed

- Modified the DNS resolution process to signal unavailability on non-Node runtimes with a `SsrfResolverUnavailableError`. This allows processing to proceed with literal-address checks while acknowledging platform limitations.

### Fixed

- Addressed potential issues with unresolvable hosts by ensuring URLs reject appropriately if DNS resolution fails outside the edge environment.

### Security

- Strengthened SSRF protections by incorporating mandatory address validation and connection pinning, thereby mitigating risks through layer-by-layer validation and control over DNS resolution and redirection.

## [2.5.0] - 2026-06-21

### Security (SSRF hardening — GHSA-65h7-9wrw-629c)

Closes the remaining SSRF bypasses left after 2.4.0, where the guard checked the
hostname **string** rather than the **resolved IP**:

- **DNS resolution** — spec URLs and external `$ref` targets are now resolved
  (Node `node:dns`) and rejected if **any** resolved address is internal. This
  closes the `http://127.0.0.1.nip.io/` (and any DNS-name-to-internal) bypass.
- **`fromURL` is now guarded** — the initial spec fetch was previously
  unprotected (no host check, blind redirect-following). It now runs through the
  same SSRF guard.
- **Redirect re-validation** — every HTTP redirect hop is re-validated against
  the guard before being followed (manual redirect handling) instead of trusting
  the client to stop at a blocked `Location`.
- **External `$ref` fetch hardening** — refs are fetched via the SSRF-safe
  client (DNS-validated, redirects refused) and the spec-load credentials
  (`headers`) are **no longer forwarded** to third-party `$ref` hosts.
- IPv4 range checks now also cover CGNAT (`100.64.0.0/10`), benchmarking
  (`198.18.0.0/15`), and `192.0.0.0/24`; IPv6 covers loopback, ULA, link-local,
  and multicast.

`RefResolutionOptions` (`allowedHosts` / `blockedHosts` / `allowInternalIPs`)
now governs the spec-URL fetch too. New `SsrfError` and the `ssrf` helpers
(`assertUrlSafe`, `safeFetch`, `isBlockedAddress`, …) are exported.

Residual: resolve-then-fetch is not connection-pinned, so a sub-second
DNS-rebinding race is not fully eliminated — combine with `allowedHosts` and
network egress controls for fully-untrusted input.

## [2.4.0] - 2026-06-18

### Added

- Introduced lazy loading for Node.js built-in modules (path and fs) in `fromFile` method to ensure compatibility with V8-isolate runtimes like Cloudflare Workers and Deno.
- Added functions to decode IPv4-mapped IPv6 addresses and dereference internal JSON pointers without using Node dependencies, improving cross-platform compatibility.

### Changed

- Updated dependency version and package manager to `yarn@4.14.1`.
- Enhanced hostname blocklist checking to prevent bypass using IPv4-mapped IPv6 addresses.
- Prevented automatic HTTP redirect following in `$Ref` resolution to improve security.

### Security

- Secured digest authentication by stripping CR/LF and backslashes in quotes and tokens to prevent header/response-splitting vulnerabilities.

## [2.3.0] - 2026-04-08

### Added

- Implemented built-in format resolvers, enriching JSON Schema with constraints based on OpenAPI format values (e.g., uuid, date-time, int32).
- Added support for custom format resolvers through `formatResolvers` option in `GenerateOptions`.
- Enabled resolution of schema formats globally with `resolveFormats` flag in `GenerateOptions`.

### Changed

- Updated engine requirement to Node.js v20 or higher.
- Upgraded `@apidevtools/json-schema-ref-parser` dependency to v15.3.5.

### Fixed

- Improved handling of OpenAPI document validation when dereferencing.
- Corrected source map misalignments during coverage reporting.

## [2.2.0] - 2026-04-07

### Added

- First release from this repository, extracted from frontmcp.

## [2.1.2] - 2025-12-27

### Changed

- Added `publish-alpha` Nx target to enable alpha publishing flow using common script.

## [2.1.1] - 2025-12-24

### Fixed

- Revised build setup to emit CJS and ESM bundles with corrected export map and sideEffects flag to improve tree shaking.
- Synced package entry points and type outputs with the new build artifacts while preserving the public API surface.

## [2.1.0] - 2025-12-19

### Added

- Introduced logger support within the OpenAPI adapter to improve observability.
- Expanded security handling with automatic auth type routing and enhanced documentation.

### Changed

- Refined security resolver examples and guidance for broader authentication scheme coverage.

## [2.0.0] - 2025-12-11

### Breaking

- Migrated to Zod v4 (now a peer dependency) and aligned JSON schema types with Zod’s v4 JSONSchema
- Renamed utility export `toJSONSchema7` to `toJsonSchema`, affecting consumers of the types/helpers

### Changed

- Updated SWC/Jest config to inline ES2022 settings and modernized tooling versions
- Adjusted exports formatting and minor parameter resolver refactors for consistency

## [1.0.0] - 2025-11-21

### Features

- Production-ready library for converting OpenAPI specifications into MCP tool definitions
- OpenAPI 3.0+ and Swagger 2.0 support
- Comprehensive operation parsing:
  - RESTful endpoint detection (GET, POST, PUT, PATCH, DELETE, etc.)
  - Path parameter extraction and validation
  - Query parameter handling
  - Request body schema conversion
  - Response schema parsing
- Advanced OpenAPI features:
  - Reference resolution ($ref) across the entire specification
  - Security scheme detection and configuration
  - Parameter conflict resolution
  - Operation naming controls and customization
- Request mapper generation:
  - Automatic parameter mapping from MCP tool inputs to HTTP requests
  - Type-safe parameter handling
  - Support for different parameter locations (path, query, header, cookie)
  - Request body transformation
- Tool metadata generation:
  - Descriptive tool names from operation IDs
  - Documentation from OpenAPI descriptions
  - Schema validation rules
- Multiple input formats:
  - JSON OpenAPI specifications
  - YAML OpenAPI specifications
  - Inline specification objects
  - URL references to remote specifications
- Type-safe TypeScript implementation
- Node.js 18+ compatibility

### Documentation

- Complete API reference
- OpenAPI conversion examples
- Integration guides for MCP servers
- Best practices for tool generation

This is the first official release of `mcp-from-openapi`, extracted from the FrontMCP framework to be published as a
standalone, reusable library for the community.
