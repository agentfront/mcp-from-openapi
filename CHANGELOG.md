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
