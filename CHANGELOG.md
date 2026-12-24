## [2.11.3] - 2026-12-24

### Fixed
- Errors in schemas no longer block tool creation or cause tool list omissions.
- Diagnoses unmatched overlay actions and ensures structured content in SDK examples.
- Considers only success responses in schemas for precise output generation.
- Aligns tool inputs with document descriptions.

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
