# Request Builder

[Home](../README.md) | [Parameter Conflicts](./parameter-conflicts.md) | [API Reference](./api-reference.md)

---

## Overview

`buildHttpRequest(tool, input, options?)` turns a generated tool plus its input values into a ready-to-send HTTP request — the mapper applied in full, including the OpenAPI serialization rules that hand-written request builders routinely get wrong.

It is a **pure function**: nothing is sent, no runtime context is consulted, and the library never imports an HTTP client.

```typescript
import { OpenAPIToolGenerator, buildHttpRequest } from "mcp-from-openapi";

const generator = await OpenAPIToolGenerator.fromURL(
  "https://api.example.com/openapi.json",
);
const [tool] = await generator.generateTools();

const request = buildHttpRequest(tool, { id: "42", filter: { tag: "news" } });

await fetch(request.url, {
  method: request.method,
  headers: request.headers,
  body: request.body as BodyInit,
  redirect: "manual",
});
```

### Redirects

Send the request with `redirect: "manual"`, as above. A redirect can lead to any host, and `fetch` takes the headers along: when the host changes it drops `Authorization` and `Cookie`, but not a credential in a header of the API's own (`X-API-Key`). A `3xx` is then an answer like any other, which you can hand to the model or follow yourself, without the credentials when its `Location` has another origin. (A browser shows only that there was one: the `type` of the response is `opaqueredirect`, its `status` 0.)

### In a browser or a worker

The generator reads files and resolves host names, so a bundle of `mcp-from-openapi` for a browser needs settings for the Node modules it imports. Leave them out, with esbuild for example:

```bash
esbuild app.js --bundle --platform=browser '--external:node:*' --external:fs --external:path --external:url
```

The generator then reads a document, and the URLs its references lead to, with `fetch`. It reads no local files there, and it cannot check which address a host name leads to (see [SSRF prevention](./ssrf-prevention.md)).

A program that already has the tools does not need the generator. Import from `mcp-from-openapi/request`, which imports no Node module:

```typescript
import { buildHttpRequest, toSdkTool, RequestBuildError } from "mcp-from-openapi/request";
import type { McpOpenAPITool } from "mcp-from-openapi/request";
```

It has `buildHttpRequest`, `toSdkTool`, `RequestBuildError`, `OpenAPIToolError` and their types, for `import` and `require`. Each entry point is a bundle of its own, so take `RequestBuildError` from the one `buildHttpRequest` comes from: `error instanceof RequestBuildError` is `false` for the class of the other.

## What it handles

| Concern         | Coverage                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Query styles    | `form` (explode both ways), `spaceDelimited`, `pipeDelimited`, `deepObject` (recursive percent-encoded brackets)                 |
| Whole query     | An OpenAPI 3.2 `in: querystring` parameter: the value is the entire query string, serialized in its media type (`wholeQuery`)    |
| `content`       | A parameter defined with `content` instead of `schema`, in a path, query, header or cookie, serialized in its media type         |
| Path styles     | `simple`, `label`, `matrix` — primitives, arrays, and objects, explode both ways                                                 |
| Headers         | `simple` serialization, RFC 7230 name check, value check (tab, space, visible ASCII, U+0080 to U+00FF; CR/LF/NUL named as injection)  |
| Cookies         | Folded `Cookie` header; `form` (the default), whose value is sent as it is or, when the header cannot carry it, percent-encoded, and the OpenAPI 3.2 `cookie` style, whose value is never encoded; RFC 6265 name/value validation |
| Reserved names  | A name the input chooses (a form whole query, an exploded `form` object in the query, an exploded `style: cookie` object) never adds or replaces a credential or a sibling parameter. It is compared by the parts common servers read in it: `api_key[]`, `api_key[x]` and `[api_key]` are `api_key`, and `filter` and `filter[owner][x]` would change `filter[owner]`. A space and a dot are `_`, and a credential's name is matched in any case (`API_KEY`) |
| `allowReserved` | `: / ? @ ! $ ' ( ) * , ;` left as they are in a query value or a form field; `& = + # [ ]` always encoded ([`allowReserved`](#allowreserved)) |
| Bodies          | JSON (incl. `+json`), `x-www-form-urlencoded` (`null` properties left out), `multipart/form-data` (`FormData`, or a `Blob` when a part needs a header), JSON lines, raw binary pass-through, text; a media type with parameters or a range too ([Body media types](#body-media-types)). JSON text goes through the same check as a parameter's (at most 1000 levels deep), and the body media type, a key of the document's `content` map, through the header value check |
| Encoding Objects | Per-field `style`, `explode` and `allowReserved` in a form body, a form whole query and a form `content` parameter; those and `contentType` and `headers` for the parts of a multipart body ([Encoding Objects](#encoding-objects)) |
| `wholeBody`     | Non-object/union bodies sent as the entire body (never wrapped)                                                                  |
| `requiredBody`  | A required flattened body is sent empty (`{}`, or an empty form) when the input gives none of its properties                     |
| Security        | Values applied only when present in `input`, and only a string, number or boolean; `bearer`/`basic` get prefixes, structured schemes (digest) pass through verbatim |
| Methods         | A standard method is sent upper-case (`GET`, `QUERY`); an OpenAPI 3.2 `additionalOperations` method is sent exactly as written in the document (`LINK`, `M-SEARCH`) because HTTP methods are case-sensitive. The method must be an RFC 9110 token, and `CONNECT` is refused                                    |
| Safety          | Header-injection guards (CR/LF), sendable header and cookie values, lone surrogates refused, path values percent-encoded per segment, and a resolved path that starts with a single `/` and keeps every segment of its template, read as a URL parser reads it, without tabs, line breaks and spaces at its end (`.`, `..`, empty values and values with a `/` or `\` are refused, see [Path values](#path-values)), http(s)-only base URLs with a host and without a fragment (a server URL of the document also without a query), unresolved path/server-template detection |

## Result shape

```typescript
interface BuiltHttpRequest {
  url: string; // base + expanded path + encoded query; always authoritative
  method: string; // standard methods upper-case ('GET', 'QUERY'); additionalOperations methods as written ('LINK')
  headers: Record<string, string>; // incl. content-type and Cookie when applicable
  query: Record<string, string[]>; // query pairs as sent (unencoded values), those of the path key first; {} for a non-form whole query
  queryString?: string; // the query exactly as in `url` after the `?`; only for a non-form whole query
  cookies: Record<string, string>; // one value per cookie name (the first, for an exploded array)
  contentType?: string; // the media type of the body; for a range, the one the value is sent in
  body?: unknown; // string | FormData | Blob (a multipart body the builder wrote) | raw binary | undefined
  rawBody?: unknown; // structured body before serialization
}
```

Things to know:

- **`url` is authoritative.** Send it as it is. `query` and `queryString` describe it for logging and inspection; re-encoding them yourself can change what the server receives (see [Do not rebuild the query string](#do-not-rebuild-the-query-string)).
- **Multipart bodies** come back as `FormData` and the `content-type` header is deliberately _not_ set — your HTTP client must add the boundary itself. `contentType` still reports `multipart/form-data` for routing. The exception is a body with a part `FormData` cannot write (a text part with a `Content-Type`, or a part header from an Encoding Object): the builder writes the body itself as a `Blob` and sets `content-type: multipart/form-data; boundary=...` in `headers`, which you send as it is ([Multipart parts](#multipart-parts)).
- **Binary bodies** (`serialization.binary`) pass through untouched (string, `Uint8Array`, `Blob`, ...), and so do bytes in a media type that is no form and no JSON; everything else serializes per the content type.
- **The records are ordinary objects.** `headers`, `query` and `cookies` have `Object.prototype` and every key is an own property, so a parameter named `constructor` or `toString` is a key like any other. Input values are read as own properties too: an inherited member such as `toString` is never a value, and neither is a value held only on a prototype (a class instance's getter).

## Server URLs

The tool's first server URL is used as the base, with `{variable}` templates substituted from their spec-declared defaults. Templates without defaults throw a `RequestBuildError` — pass an explicit `baseUrl` in that case (it always wins over the spec's servers). A default can name another variable, in any order; a name put together from pieces (`{{a}}`) is not one.

The path is added to the end of the base URL. A server URL of the document with a query (`https://api.example.com/v1?key=k`) is a `RequestBuildError`, because the path would become a part of the query, and OpenAPI 3.2 forbids such a server URL. So is a fragment (`https://api.example.com/#top`), in a server URL and in a `baseUrl`: it is never sent, and the path with it.

The base is read as a URL parser reads it, so the host you see is the host that is called: tabs and line breaks are dropped, and a base with a backslash in its host, or one that is no URL, is refused. A server URL of the document with a user name or a password (`https://user:pass@api.example.com`) is refused too: a document has no credentials to give, and the text before an `@` can look like a host. Your own `baseUrl` can have them.

A `baseUrl` of yours (the option here, or that of `fromURL` and the other loaders) can have a query, and the path and the query of the request stand behind it as text. `https://api.example.com/v1?key=k` sends `GET /v1?key=k/items`, which is no request the API knows. A proxy that takes the URL in a parameter (`https://proxy.example.com/?url=`) gets the path, but with two or more query parameters all but the first go to the proxy. This form is right for every request:

```typescript
const request = buildHttpRequest(tool, input, { baseUrl: "https://api.example.com/v1" });
const url = `https://proxy.example.com/?url=${encodeURIComponent(request.url)}`;
```

The names in the query of a `baseUrl` are yours. A request that would send one of them a second time is a `RequestBuildError` (`RESERVED_NAME`), whether the second is a parameter or a credential of the document, a pair of its path key, or a name the input chooses ([Names the input chooses](#names-the-input-chooses)). They are compared decoded, in any case, and up to a first `[`. A document can still add a name that your `baseUrl` does not have. When the proxy reads more parameters than the one you give, use the form above.

A base without a host (`https://`) is refused too: a request needs a host. A message shows the URL only up to its `?` or `#`, and `***` for a user name and a password in it.

## The key of a path

A key of `paths` is a path, and some documents write more in it. The builder sends what the document means:

| In the key | What is sent |
| --- | --- |
| A query (`/feed?format=json`) | The query as it is written, before the inputs: `/feed?format=json&q=news`. Its pairs are the first in `request.query`. A path parameter can stand in it (`/feed?id={id}`) |
| A fragment (`/bucket#acl`) | Not sent. Documents use it to tell two operations of one path apart |
| A `%` that begins no escape (`/sale/100%`) | `%25`. An escape (`%20`) stays as it is |
| A tab or a line break, and spaces or control characters at the end (`/pets `) | Not sent: a URL parser drops them. A space before the `?` or `#` of the key is sent as `%20` |

The names of such a query belong to the operation:

- **A parameter or a credential with the same name** takes the place of the pair when it has a value, so the name is sent once. Without a value the pair of the document is sent.
- **A name the input chooses** (a property of an exploded object or of a form whole query) cannot be one of them ([Names the input chooses](#names-the-input-chooses)). A path parameter that stands for a name (`/feed?{field}=1`) is such an input too: it cannot give the name of a credential, of another query parameter or of another pair.
- **A whole query that is one value** (JSON) cannot stand beside it and is a `RequestBuildError`.

## Limits

Two limits keep the size of a request near the size of its input. Both are far above what a server takes, and an ordinary call does not come near them:

| Limit | Value | Why this value |
| --- | --- | --- |
| A name on the wire: of a parameter, a field, a cookie or a header, with its brackets | 8,192 characters | The longest request line most servers take |
| Text the builder writes again: a name and a separator for each item of a list and each property below it, the headers a document gives the parts of a multipart body, about 130 characters around each part of one the builder writes itself (a boundary and the names of the headers), and a path value for each further place that names it | 4,194,304 characters for a request | A server refuses a query or a form of that size: nginx takes 1 MB of a body by default, and PHP 1,000 fields |

A request past one of them is a `RequestBuildError` (`UNSUPPORTED_VALUE`), before the text is written. The values themselves are not counted: a body can be as long as you give it. A long list is best sent as JSON, which writes no names.

## Path values

A path parameter's value fills one segment of the path, so it cannot contain `/` or `\`. This holds for every style, for each item of an array, for the property names and values of an object, and for the text of a parameter defined with `content`. Such a value is a `RequestBuildError` that names the parameter. An empty value, `.` and `..` are refused too, and so are these with something after a `;` (`;v=1`, `..;`, `..;v=1`): some servers take that for parameters of the segment, leave it out and read an empty segment or `..`. A `;` after anything else is sent as `%3B`. What the document itself writes before a parameter is filled as it stands, also when it starts a segment with `;` or `.;` (`/files/;v={id}`, `/files/%3Bv={id}`).

For an API whose ids contain a slash (`group/project`, `@scope/name`), set `allowPathSlashes`, which sends it as `%2F`:

```typescript
// a tool for GET /projects/{id}
buildHttpRequest(tool, { id: "group/project" }); // RequestBuildError
buildHttpRequest(tool, { id: "group/project" }, { allowPathSlashes: true }).url;
// 'https://api.example.com/projects/group%2Fproject'
```

- A `\` is still refused, and so is a value with an empty, `.` or `..` segment when it is split at `/` (`a//b`, `/a`, `../a`), also written with `%2e` (`a/%2e%2e`, `%2e%2e`) or with something after a `;` (`a/;v=1`, `a/..;v=1`). Each item, property name and property value is checked on its own; one that is empty is sent as before.
- The option applies to every path parameter of the call, so pass it only for the tools that need it.
- JSON text writes `"`, `\` and control characters inside a string with a `\`, so a path parameter with `content: application/json` cannot carry them. It cannot carry a URL such as `https://host/x` either, because `//` holds an empty segment.

The base URL, the literal segments of the path template, and query, header, cookie and body values are not affected. A path parameter in the query of a path key (`/a?ref={id}`) follows the same rules.

## Explode defaults

`explode` follows the OpenAPI table: `true` for `form` (and `deepObject`), `false` for every other style — a `spaceDelimited` array without an explicit `explode` serializes space-joined, not as repeated keys.

## `allowReserved`

`allowReserved: true` on a query parameter, or in the Encoding Object of a form field, keeps the characters OpenAPI calls reserved readable instead of percent-encoding them. It is not a way to send any character raw: a value is user data, so the characters that would change what the receiver reads as the query or the form are always encoded. It is about values: a name is percent-encoded in full, its brackets too (`filter%5Btag%5D`, `ids%5B%5D`).

| Characters in the value | With `allowReserved: true` |
| --- | --- |
| `:` `/` `?` `@` `!` `$` `'` `(` `)` `*` `,` `;` | Left as they are |
| `&` `=` | Always `%26`, `%3D`: a value cannot end its pair or start another, so it can never add a query parameter (such as a credential) |
| `+` | Always `%2B`: a form reads a raw `+` as a space |
| `#` | Always `%23`: a raw one would end the query and start a fragment |
| `[` `]` | Always `%5B`, `%5D`: not allowed in a query (RFC 3986) |
| A valid percent-encoded triple (`%41`) | Passes through unchanged |
| Any other `%` (`50%`, `%zz`) | `%25` |
| Everything else (space, non-ASCII, ...) | Percent-encoded as always (a space is `%20` in a query and `+` in a form) |

```typescript
// a query parameter `p` with allowReserved: true, and a query credential `api_key`
buildHttpRequest(tool, { p: "a/b?c:d@e" }).url; // 'https://api.example.com/items?p=a/b?c:d@e'
buildHttpRequest(tool, { p: "x&api_key=attacker", key: "real" }).url;
// 'https://api.example.com/items?p=x%26api_key%3Dattacker&api_key=real'
buildHttpRequest(tool, { p: "a#b" }).url; // 'https://api.example.com/items?p=a%23b'
buildHttpRequest(tool, { p: "%41 50%" }).url; // 'https://api.example.com/items?p=%41%2050%25'
```

Where it applies:

| Destination | Effect of `allowReserved` |
| --- | --- |
| A query parameter (any style; each item of an array and each value of an object) | As in the table, with one exception: in a value joined with commas (`style: form`, `explode: false`) a comma inside an item is `%2C`, so that it can be told from the commas that join the items (`p=a%2Cb,c`) |
| A field of an `application/x-www-form-urlencoded` body, form whole query or form `content` parameter whose Encoding Object sets it | The same characters, with a space as `+` |
| A `multipart/form-data` part | None: parts are not percent-encoded |
| A path parameter | None: `?`, `#` and `%` are always encoded and a `/` is refused, or sent as `%2F` with `allowPathSlashes` ([Path values](#path-values)), so a value stays one path segment |
| A header or a cookie parameter | None: the mapper keeps the flag, the builder does not read it |
| A parameter defined with `content`, a non-form whole query | None: OpenAPI says it does not apply, and the mapper entry has no `allowReserved` |

Before this release `allowReserved: true` left `& = + # [ ]` raw in a query value and read a percent-encoded triple as text (`%41` was sent as `%2541`), so an input value could add query pairs or cut the query short; see [Changes to existing output](./openapi-versions.md#allowreserved-and-the-query-string).

## Parameters defined with `content`

A parameter can be defined with `content` (one media type and its schema) instead of `schema`. OpenAPI says `style`, `explode` and `allowReserved` do not apply to it: the value is serialized in the media type. The generator reads it in every version, for every location:

- the input schema is the media type's `schema`, annotated `x-parameter-content-type`. A media type with no schema gives an unconstrained input (`{}`) for a JSON media type (`application/json`, `application/*+json`), `{ type: 'object' }` for `application/x-www-form-urlencoded` (its value is built from an object) and `{ type: 'string' }` for any other, since its value is sent as written (`text/plain`, `application/xml`, and `text/json`, which is not a JSON media type here). The input schema and `buildHttpRequest` read the media type the same way (parameters and case ignored), so a value the input schema allows is one the builder accepts;
- the mapper entry carries `serialization: { contentType }` (and the media type's `encoding`, when it has one) and no `style`, `explode` or `allowReserved`;
- a parameter that has both `schema` and `content` is read as `schema`, as it always was (an `in: querystring` parameter is the exception: it is defined by `content`);
- a `content` that holds several media types (the specification allows one) uses one of them, chosen as a request body's is ([Content Type Selection](./parameter-conflicts.md#content-type-selection); one without a schema counts like the others). A `content` that is empty or not a map is ignored: the parameter is read as a string.

Each of these cases, and three more, records an `INVALID_PARAMETER_CONTENT` warning and the document stays valid: a parameter that defines both `schema` and `content`; a media type that is not a Media Type Object (`null`, a string); a media type left as a `$ref` that was not resolved (`dereference: false`; only generation sees it); and a media type that declares `itemSchema`, which describes the items of a stream and is not read for a parameter. The message says what is used instead.

`buildHttpRequest` serializes the value by its media type first, then applies the location's own escaping:

| Media type | Value | Serialized as |
| --- | --- | --- |
| `application/json`, `application/*+json` | any JSON value | The JSON text. A string is quoted: `"abc"` |
| `application/x-www-form-urlencoded` | an object | A form string (`a=1&b=x`), the one a form body gets: an array property is one pair per item, an object property is JSON text, and a `null` or `undefined` property is left out (see [Form serialization](#form-serialization)) |
| any other (`text/plain`, `application/xml`, ...) | a string, number, boolean or bigint | The value as it is |

| Location | What is sent |
| --- | --- |
| `path` | The text, percent-encoded, in place of `{name}`. It cannot contain `/` or `\` ([Path values](#path-values)) |
| `query` | One `name=value` pair with the text percent-encoded; `query[name]` holds the unencoded text |
| `header` | The text unchanged (no percent-encoding), which must be a valid header value ([Header and cookie values](#header-and-cookie-values)). JSON text is written in ASCII: every character from U+007F up becomes `\uXXXX`, so JSON is always sendable |
| `cookie` | A form string percent-encoded as a whole (`c=a%3D1%26b%3Dx`), as in a query. Any other text unchanged, which must hold only RFC 6265 cookie-octets. JSON strings and objects are refused (they contain `"`), and so is any text with whitespace, a comma, `;`, `\` or a non-ASCII character. A JSON number or boolean passes. The generator warns about a JSON cookie whose schema allows a string, object or array (`COOKIE_CONTENT_NOT_SENDABLE`) |

```typescript
import { OpenAPIToolGenerator, buildHttpRequest } from "mcp-from-openapi";

const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.1.0",
  info: { title: "Places", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/places": {
      get: {
        operationId: "findPlaces",
        parameters: [
          {
            name: "coordinates",
            in: "query",
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["lat", "long"],
                  properties: { lat: { type: "number" }, long: { type: "number" } },
                },
              },
            },
          },
          { name: "X-Filter", in: "header", content: { "application/json": { schema: { type: "object" } } } },
        ],
        responses: { 200: { description: "ok" } },
      },
    },
  },
});
const [tool] = await generator.generateTools();

tool.mapper[0];
// { inputKey: 'coordinates', type: 'query', key: 'coordinates', required: true,
//   serialization: { contentType: 'application/json' } }

const request = buildHttpRequest(tool, { coordinates: { lat: 10, long: 20 }, "X-Filter": { tag: "news" } });
request.url; // 'https://api.example.com/places?coordinates=%7B%22lat%22%3A10%2C%22long%22%3A20%7D'
request.query; // { coordinates: ['{"lat":10,"long":20}'] }
request.headers; // { 'X-Filter': '{"tag":"news"}' }
```

The value is the structured value, not its text: pass the object, not a JSON string. A string given to an `application/json` parameter is a JSON string, so it is quoted and escaped once more.

`null` is a JSON value, so a **required** JSON parameter sends it (`filter=null`). For an optional one, and in any other media type, `null` means that the parameter is not given, as it does for a parameter with a `schema`: some clients send `null` for each input they leave out.

## Whole-query parameters

An OpenAPI 3.2 parameter `in: querystring` holds the entire query string, serialized by its media type. The generator makes it one input whose mapper entry has `type: 'query'` and `wholeQuery: true` (the counterpart of `wholeBody`), with `serialization.contentType` set to the media type. The entry's `key` is the parameter's name, which is never sent. The input property is annotated `x-parameter-location: 'query'` and `x-parameter-whole-query: true`.

| Media type | Query string | `request.query` | `request.queryString` |
| --- | --- | --- | --- |
| `application/x-www-form-urlencoded` | The object's properties as `name=value` pairs, as a form body writes them (space as `+`; an array is one pair per item; a nested object is JSON text; a `null` property is left out), or as the field's Encoding Object says ([Encoding Objects](#encoding-objects)) | The pairs | absent |
| JSON (`application/json`, `+json`) | The percent-encoded JSON text of the value | `{}` | The encoded text |
| any other (`text/plain`) | The value percent-encoded | `{}` | The encoded text |

```typescript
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
            name: "query",
            in: "querystring",
            content: {
              "application/json": {
                schema: { type: "object", properties: { q: { type: "string" }, limit: { type: "integer" } } },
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

tool.mapper[0];
// { inputKey: 'query', type: 'query', key: 'query', required: false,
//   serialization: { contentType: 'application/json' }, wholeQuery: true }

const request = buildHttpRequest(tool, { query: { q: "a b&c", limit: 5 } });
request.url; // 'https://api.example.com/search?%7B%22q%22%3A%22a%20b%26c%22%2C%22limit%22%3A5%7D'
request.query; // {}
request.queryString; // '%7B%22q%22%3A%22a%20b%26c%22%2C%22limit%22%3A5%7D'
```

An optional whole-query parameter that is absent adds nothing (no `?`). A value that serializes to an empty string (`''` as `text/plain`, an empty object as a form) gives a `url` without `?`; for a non-form media type `queryString` is then `''`.

A form-urlencoded whole query applies the media type's Encoding Objects (`serialization.encoding`), field by field, as a form body does: `?ids=1,2` for `encoding: { ids: { style: "form", explode: false } }`. See [Encoding Objects](#encoding-objects).

**Query credentials.** A security `apiKey` entry `in: query` is added to a form whole query as one more `name=value` pair, in mapper order. A JSON or other whole query has no pairs to add it to, so a credential value in the input is a `RequestBuildError`: send the credential in a header or a cookie. When the whole-query value is absent, the credential is sent as an ordinary pair. A form whole query may not name a pair after a credential either ([Names the input chooses](#names-the-input-chooses)). The generator warns about the JSON or other case before any call is made (`QUERYSTRING_WITH_QUERY_CREDENTIAL`, one per scheme).

**Structural rules.** The OpenAPI 3.2 rules are checked before any value is read, so they fail whatever the input holds: a whole-query entry must be a non-security `type: 'query'` entry with a `serialization.contentType` (a media type is how the value is serialized, so an entry without one fails even when the input leaves the parameter out), a tool has at most one, and none may sit next to another non-security `query` entry. The generator never produces such a mapper; a hand-made or modified tool can.

### Do not rebuild the query string

A non-form whole query is **one serialized value, not name/value pairs**. Code that takes `request.url` apart and puts it back through a pairs API corrupts it. Reading it with `URLSearchParams` takes the whole JSON text for the name of a pair that has no value, and writing it back changes the encoding (`%20` becomes `+`) and appends a `=`:

```typescript
const request = buildHttpRequest(tool, { query: { q: "a b&c", limit: 5 } });

const url = new URL(request.url);
url.searchParams.append("apiKey", "k"); // wrong
url.toString();
// 'https://api.example.com/search?%7B%22q%22%3A%22a+b%26c%22%2C%22limit%22%3A5%7D=&apiKey=k'
```

Compared with `request.url`, the space is now written `+`, a stray `=` follows the JSON text, and a second pair was added, so the server no longer receives the JSON text of the value. The same happens with `url.search = new URLSearchParams(url.searchParams).toString()` and with any code that rebuilds the query from `request.query` (which is `{}` here).

The safe pattern: send `request.url` as it is, change the origin with the `baseUrl` option rather than by editing the URL, and add nothing to the query yourself. When you must add a pair, do it on the string, and only when `queryString` is absent:

```typescript
import type { BuiltHttpRequest } from "mcp-from-openapi";

function withExtraPair(request: BuiltHttpRequest, name: string, value: string): string {
  if (request.queryString !== undefined) {
    throw new Error("the query string is one serialized value: it has no name=value pairs to add to");
  }
  const separator = request.url.includes("?") ? "&" : "?";
  return `${request.url}${separator}${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
}
```

This is correct for every other query (and for a form whole query), where `url` is made of pairs. Even there, changing `new URL(request.url).searchParams` re-serializes the whole query: `filter%5Btag%5D=news&path=a/b:c&q=a%20b` becomes `filter%5Btag%5D=news&path=a%2Fb%3Ac&q=a+b` (`allowReserved` characters are escaped again, `%20` becomes `+`), so prefer the string form. Reading the URL does not change it: `new URL(request.url).href` equals `request.url`; only the pairs API rewrites the query.

## Form serialization

One serializer writes every `application/x-www-form-urlencoded` object: a form request body, a form whole query and a form `content` parameter, so all three behave alike, but for the comma that joins a list, which is raw only in a query string ([Delimiters](#encoding-objects)). A field without an Encoding Object is written by the Encoding Object defaults: an array property is one pair per item (an item that is an object or an array is its JSON text), an object property is its JSON text, and any other value is its string form. A property that is `undefined` **or `null`** is left out, as an absent parameter is, because a form has no way to write null (before, a `null` in a form body was sent as the text `null`). A `null` array item is still a `RequestBuildError`. A field with an Encoding Object follows it ([below](#encoding-objects)).

Only the form serializers drop `null`. A JSON body keeps it (`{"a":"1","z":null}`), and a `multipart/form-data` part without an Encoding Object with a `null` value is still sent as the text `null`, as is a `null` item of a list there (a field with an Encoding Object leaves `null` out, like a form).

```typescript
// a form body { a: '1', z: null }
buildHttpRequest(tool, { a: "1", z: null }).body; // 'a=1'
```

## Body media types

The media type of a body is a key of the document's `content` map. The builder reads it without its parameters and in any case, so `application/x-www-form-urlencoded; charset=utf-8` is a form and `application/json; charset=utf-8` is JSON:

| Media type | Body | `content-type` |
| --- | --- | --- |
| `application/json`, `application/*+json` | JSON text; a string is quoted | As the document writes it, parameters included |
| `application/x-www-form-urlencoded` | A form string ([Form serialization](#form-serialization)) | As the document writes it, parameters included |
| `multipart/form-data` | A `FormData`, or a `Blob` the builder wrote ([Multipart parts](#multipart-parts)) | Not set, or with the boundary of the `Blob`. A `boundary` in the document is not used: each body has its own |
| JSON lines: `application/jsonl`, `application/x-ndjson` (each with and without `x-`, and `jsonlines`) | A list is one JSON text per item, each ended by a line feed | As the document writes it |
| `application/json-seq`, `application/*+json-seq` | A list is one JSON text per item, each after a record separator (U+001E) and ended by a line feed (RFC 7464) | As the document writes it |
| A range (`*/*`, `application/*`, `application/*+json`, `image/*`) | See below | One media type, never the range |
| Any other | A string, a number or a boolean as text, an object or a list as JSON text, bytes as they are | As the document writes it |

A form or multipart body in a media type **with parameters** also takes a string, which is sent as it is: a form you wrote yourself. A JSON body does not: a string you wrote with `JSON.stringify` is quoted a second time, in `application/json; charset=utf-8` as in `application/json`. Pass the value itself, or, to send your own text, replace `body` in the request the builder returns.

**A range** says what the API accepts, so the value decides what is sent:

| Value | `content-type` |
| --- | --- |
| Bytes (a `Blob`, a `Uint8Array`, ...), or a body marked `serialization.binary` | As they are. The type of the `Blob`, whatever it is, else `application/octet-stream` |
| A string, in `*/*` or `text/*` | `text/plain`, as it is |
| A string, in a range of files (`image/*`, `audio/*`, `multipart/*`) | `application/octet-stream`, as it is |
| Anything else (a string in `application/*` too, which is quoted) | `application/json` |

**A file or bytes inside a value.** JSON has no form for a `Blob`, a `File`, a `Uint8Array`, an `ArrayBuffer` or a stream: `JSON.stringify` writes `{}` or a map of numbers. The builder refuses them wherever it writes JSON text, in a body, a part, a form field or a parameter, and wherever a value has to be text. Send them as a part of a multipart body or as the whole body, or as text (base64) where the API takes that. A Node `Buffer` inside a value is written as `JSON.stringify` writes it (`{"type":"Buffer","data":[...]}`), because it has a JSON form of its own.

## Encoding Objects

The `encoding` map of a form media type gives each field its own serialization. The generator puts it on the mapper (`serialization.encoding`: a flattened body property carries its own field's entry, a whole body, a whole query or a `content` parameter the full map), and `buildHttpRequest` applies it in `application/x-www-form-urlencoded` bodies, form whole queries and form `content` parameters, and in `multipart/form-data` bodies. A field with no entry is written by the defaults of the Encoding Object: as described above in a form, and as described in [Multipart parts](#multipart-parts) in a multipart body. An Encoding Object or a map of the wrong shape (a string, a `style` that is not a string, a `contentType` that names no media type) is a `RequestBuildError`.

**Styled fields.** An Encoding Object that gives `style`, `explode` or `allowReserved` makes its field serialize like a query parameter with the same values ("the behavior follows the same values as `query` parameters, including default values"): `style` is `form` (the default), `spaceDelimited`, `pipeDelimited` or `deepObject`, and `explode` defaults to `true` for `form` and `deepObject`, `false` for the others. Giving only `allowReserved` is enough: an object field then becomes exploded `form` pairs, not JSON text. **`contentType` is ignored for a styled field**, as OpenAPI 3.2 specifies (3.0.4 recommends it).

**Fields by content type.** An Encoding Object with none of the three is serialized by `contentType`, or by the default for the value when it has none: JSON text for an object or array item, the string form of a primitive. An array is one value per item. A `contentType` is read like a `content` parameter's media type: JSON text, a form string, or a primitive as it is (an object under `text/plain` is a `RequestBuildError`). In a multipart body the part also carries that `Content-Type`.

| Encoding of `ids: [1, 2, 3]` and `filter: { a: 1, b: 2 }` | `application/x-www-form-urlencoded` body | `multipart/form-data` parts |
| --- | --- | --- |
| none | `ids=1&ids=2&ids=3`, `filter=%7B%22a%22%3A1%2C%22b%22%3A2%7D` | `ids`: three parts `1`, `2` and `3`; `filter`: one part `{"a":1,"b":2}` with `Content-Type: application/json` |
| `style: form` (exploded by default) | `ids=1&ids=2&ids=3`, `a=1&b=2` | `ids`: three parts; `a` and `b`: one part each |
| `style: form`, `explode: false` | `ids=1%2C2%2C3`, `filter=a%2C1%2Cb%2C2` (in a query: `ids=1,2,3`, `filter=a,1,b,2`) | `ids`: one part `1,2,3`; `filter`: one part `a,1,b,2` |
| `style: spaceDelimited` | `ids=1+2+3`, `filter=a+1+b+2` (in a query: `ids=1%202%203`, `filter=a%201%20b%202`) | `ids`: one part `1 2 3`; `filter`: one part `a 1 b 2` |
| `style: pipeDelimited` | `ids=1%7C2%7C3`, `filter=a%7C1%7Cb%7C2` | `ids`: one part `1\|2\|3`; `filter`: one part `a\|1\|b\|2` |
| `style: deepObject` | `filter%5Ba%5D=1&filter%5Bb%5D=2`; an array is `ids=1&ids=2&ids=3` | `filter[a]` and `filter[b]`: one part each |
| `contentType: application/json` | `ids=1&ids=2&ids=3` (each item JSON text: `"a"` for the string `a`), `filter=%7B%22a%22%3A1%2C%22b%22%3A2%7D` | `ids`: three parts and `filter`: one, each with `Content-Type: application/json` |
| `contentType: text/plain` | `ids=1&ids=2&ids=3`; an object is refused | `ids`: three parts with `Content-Type: text/plain`; an object is refused |
| `contentType: application/json` and `style: form` | `contentType` is ignored: `a=1&b=2` | `contentType` is ignored: parts `a` and `b`, no `Content-Type` |

Each cell was produced by `buildHttpRequest`. More rules:

- **`deepObject`** writes one pair per property with the bracket name `filter[a]`, whose brackets are percent-encoded in a form body and in a query (`filter%5Ba%5D`). A nested object nests the brackets (`deep[a][b]=1`: OpenAPI leaves nested objects to the implementation), and an array property repeats the name (`deep[a][c]=1&deep[a][c]=2`). An array of objects, as the value or under a property, has no form servers agree on (`items[0][key]`, `items[][key]`) and is a `RequestBuildError`; so is an array item that is an object under any other style. Without an Encoding Object each such item is its JSON text.
- **Delimiters.** An array with `explode: false`, `spaceDelimited` or `pipeDelimited` is one value with its items joined by `,`, a space or `|`, and an object one with its names and values joined the same way. In the query string (a query parameter or a form whole query) the comma that joins the items of a list, or the names and values of an object, is raw, and a comma inside one of them is `%2C`: `['a,b', 'c']` is `ids=a%2Cb,c`, which a server can split before it decodes. A space and a `|` are not allowed in a query, so these delimiters are always percent-encoded (`%20`, `%7C`) and cannot be told from the same character in an item. In a form body the delimiter is percent-encoded like any other character (`%2C`, `+`, `%7C`; see the known gap in [OpenAPI Versions](./openapi-versions.md#known-gaps)), unless the field sets `allowReserved`, which keeps the comma raw (`ids=1,2,3`).
- **`allowReserved`** follows [the table above](#allowreserved) in a form body and form whole query; a multipart part is never percent-encoded.
- **Names the input chooses.** The names `deepObject` brackets and an exploded object put on the wire come from the input, so they are checked against the other fields of the body, the query pairs of the tool and its credentials like any other ([Names the input chooses](#names-the-input-chooses)): an exploded `meta` object with a property `token` in a form that also has a `token` field is a `RequestBuildError`, in a form body, a form whole query and a multipart body alike.
- **`null`** is left out of a field that has an Encoding Object, in a multipart body as in a form (a field without one keeps `null` as the text `null` in multipart). A `null` item of a list with an Encoding Object is a `RequestBuildError`, unless its `contentType` is JSON.

```typescript
import { OpenAPIToolGenerator, buildHttpRequest } from "mcp-from-openapi";

const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.1.0",
  info: { title: "Orders", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        requestBody: {
          content: {
            "application/x-www-form-urlencoded": {
              schema: {
                type: "object",
                properties: {
                  ids: { type: "array", items: { type: "integer" } },
                  metadata: { type: "object", properties: { plan: { type: "string" } } },
                  next: { type: "string" },
                },
              },
              encoding: {
                ids: { style: "pipeDelimited" },
                metadata: { style: "deepObject", explode: true },
                next: { allowReserved: true },
              },
            },
          },
        },
        responses: { 200: { description: "ok" } },
      },
    },
  },
});
const [tool] = await generator.generateTools();

tool.mapper.find((m) => m.inputKey === "metadata")?.serialization;
// { contentType: 'application/x-www-form-urlencoded',
//   encoding: { metadata: { style: 'deepObject', explode: true } } }

buildHttpRequest(tool, { ids: [1, 2, 3], metadata: { plan: "pro" }, next: "/orders?page=2&x=1#top" }).body;
// 'ids=1%7C2%7C3&metadata%5Bplan%5D=pro&next=/orders?page%3D2%26x%3D1%23top'
```

### Multipart parts

A `multipart/form-data` field follows its Encoding Object the same way, and a body with parts that need a header is written by the builder:

- **A field without an Encoding Object**: a `Blob` or `Uint8Array` is a file part, an object one part holding its JSON text with `Content-Type: application/json`, any other value its string form.
- **A list** is one part per item, all with the name of the field, unless its Encoding Object joins the items (`explode: false`, or a style such as `pipeDelimited`). Without an Encoding Object each item is sent by what it is: a file as a file part, an object or a list inside the list as a JSON part with `Content-Type: application/json`, any other item as its string form. An empty list has no part, so the API sees no difference from a field that is not given.
- **A file part** (a `Blob`, a `File` or bytes) keeps its own type; one that has none takes the `contentType` of its Encoding Object. `contentType` may list several media types (`image/png, image/jpeg`): the first is used. A range such as `image/*` names no one type, so it writes no `Content-Type` and a file part keeps its own.
- **Part `Content-Type`.** A field with a `contentType` (and no style) writes it on each of its parts. Without one, with or without an Encoding Object, an object (or an object item of an array) gets `Content-Type: application/json`, its default in OpenAPI; a primitive gets none (`text/plain` is the multipart default), so an array of primitives is one part per item without a `Content-Type`.
- **Part `headers`.** A header of the Encoding Object is sent only when its `schema` fixes exactly one value (`const`, or an `enum` with one member that is a string, number or boolean): a Header Object describes a header without giving its value, and the input has no place for one, so a header whose value is open is left out. `Content-Type` and `Content-Disposition` are ignored there (the first has its own field, the second is the builder's). The name and value are checked like any header (RFC 7230 token, no CR or LF, sendable characters). RFC 7578 tells receivers to ignore part headers other than those three; the builder sends the ones the document asks for all the same.
- **The body.** When any part has a `Content-Type` of its own or a header, `FormData` cannot write it, so the builder writes the body: `request.body` is a `Blob`, `request.headers['content-type']` is `multipart/form-data; boundary=mcp-from-openapi-<random>` and `contentType` still says `multipart/form-data`. Otherwise the body is `FormData` and `content-type` is left for your HTTP client, as before.

```typescript
const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.1.0",
  info: { title: "Uploads", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/reports": {
      post: {
        operationId: "uploadReport",
        requestBody: {
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: {
                  meta: { type: "object", properties: { title: { type: "string" } } },
                  file: { type: "string", format: "binary" },
                  tags: { type: "array", items: { type: "string" } },
                },
              },
              encoding: {
                meta: { contentType: "application/json", headers: { "X-Version": { schema: { const: 2 } } } },
                tags: { style: "pipeDelimited" },
              },
            },
          },
        },
        responses: { 200: { description: "ok" } },
      },
    },
  },
});
const [tool] = await generator.generateTools();

const request = buildHttpRequest(tool, {
  meta: { title: "Q3" },
  file: new Blob(["data"], { type: "text/csv" }),
  tags: ["a", "b"],
});
request.body instanceof Blob; // true
request.headers["content-type"]; // 'multipart/form-data; boundary=mcp-from-openapi-<random>'
await (request.body as Blob).text();
// --mcp-from-openapi-<random>
// Content-Disposition: form-data; name="meta"
// Content-Type: application/json
// X-Version: 2
//
// {"title":"Q3"}
// --mcp-from-openapi-<random>
// Content-Disposition: form-data; name="file"; filename="blob"
// Content-Type: text/csv
//
// data
// --mcp-from-openapi-<random>
// Content-Disposition: form-data; name="tags"
//
// a|b
// --mcp-from-openapi-<random>--
```

(Lines end with CRLF.) Before this release the same call returned a `FormData` with `meta` as a plain text field (`{"title":"Q3"}`, no `Content-Type`, no `X-Version`) and `tags` as `["a","b"]`, and no `content-type` header.

## Names the input chooses

Five serializations let the **input** decide the names that go on the wire, because an object's property names become the names themselves:

- a form whole query (`in: querystring`, `application/x-www-form-urlencoded`): every property is a query pair;
- an exploded `form` object in the query (`style: form`, `explode: true`, the default for an object): the parameter's name disappears and each property is a pair;
- a `style: deepObject` object in the query: each property is a pair with a bracket name (`filter[a]`, nested `filter[a][b]`), and such a name is refused when another query entry is literally named `filter[a]`;
- an exploded `style: cookie` object: each property is a cookie;
- a field of a form body, a form whole query or a multipart body whose [Encoding Object](#encoding-objects) explodes an object (`style: form`) or writes `deepObject` brackets (`meta[a]`): each property is a form field.

An input that names a property `api_key` would add a query pair or a cookie of that name, which is how a value chosen by the caller could add or replace a credential (or override a sibling parameter). `buildHttpRequest` refuses such a name with a `RequestBuildError` when another mapper entry in the same location puts that name on the wire:

- **a credential** (a security entry in the query or a cookie), whether or not this call supplies it, because a framework may add the credential after the request is built;
- **a sibling parameter** (another `query` or `cookie` entry), whether or not it has a value, so one parameter's input cannot override another.

An entry's own name is allowed (the exploded object `filter` may have a property `filter`). Names are compared as common servers read them: a space and a dot are `_` (`page.size` is `page_size`), what follows the first `[` does not count (`page[]` is `page`), and upper and lower case differ, but for the name of a credential. The names of a query in the path key are compared too ([The key of a path](#the-key-of-a-path)), and those of a query in your `baseUrl`, in any case ([Server URLs](#server-urls)). For cookies, two exploded objects that name the same cookie are refused as well, instead of one replacing the other. `context` holds `param`, `inputKey`, `location`, `name` and `reservedBy` (the input key of the entry that holds the name). The `deepObject` names are checked like the others: a query parameter `filter` with `style: deepObject` and a property `a` next to a sibling query parameter literally named `filter[a]` is refused (the input key `filter` names `filter[a]`, which `filter[a]` holds), and in a form body or multipart body a field named `meta[a]` next to a `deepObject` field `meta` that has a property `a` is refused the same way. Only a JSON whole query has no names to check, because its value is one serialized text.

```typescript
// An `apiKey` scheme `key` in the query (named api_key) and an exploded `filter` object in the query
buildHttpRequest(tool, { filter: { color: "blue" }, key: "S3CRET" }).url;
// 'https://api.example.com/items?color=blue&api_key=S3CRET'

buildHttpRequest(tool, { filter: { color: "blue", api_key: "ATTACKER" } });
// RequestBuildError: The input of query parameter 'filter' (input key 'filter') names the query
// parameter 'api_key', which this tool reserves for the credential of security scheme 'key'
```

Before, the second call built `https://api.example.com/items?color=blue&api_key=ATTACKER` when the credential was not supplied, and `?api_key=ATTACKER&api_key=S3CRET` when it was.

**A mapper written by hand.** Names are compared the same way for mappers written by hand: an entry with the location and name of a security entry (a header in any case, a query parameter or a cookie as it is written) is left out, as the generator leaves such a parameter out of a tool.

## Header and cookie values

Values are sent as they are, but for a cookie in the default style, so the builder refuses what a client would refuse later, naming the parameter.

**Header values** may hold tab, space, visible ASCII (U+0020 to U+007E) and U+0080 to U+00FF. CR, LF and NUL keep their injection error. Any other control character, DEL, and any character above U+00FF (a lone surrogate included) is a `RequestBuildError` that names the character and its index. Before, such a value was built and failed inside the HTTP client (`new Headers({ 'X-Note': '€5' })` throws `TypeError: Cannot convert argument to a ByteString because the character at index 0 has a value of 8364 which is greater than 255`). A JSON `content` header is written in ASCII, so it always passes: `{ city: 'München €' }` is sent as `{"city":"M\u00fcnchen \u20ac"}`.

**Cookie values** are checked by kind:

| Cookie | Allowed in a value |
| --- | --- |
| A credential | Anything except control characters, whitespace (U+00A0 included), `"`, `;`, `\` and characters above U+00FF. A comma and U+0080 to U+00FF are tolerated |
| A cookie parameter without `style: cookie` or `content` | Any text. One with a character a credential cannot have is percent-encoded ([Cookies](#cookies-and-style-cookie)) |
| A form as `content` | Any object: its text is percent-encoded as a whole |
| `style: cookie` and any other `content` cookie | RFC 6265 cookie-octets only: printable ASCII except space, `"`, `,`, `;` and `\`. No non-ASCII character |

**Header names.** A mapper entry cannot name a header the HTTP client writes (`Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, ...), and that of a credential none a proxy or a framework routes by either (`X-Forwarded-*`, `X-HTTP-Method-Override`, ...): it is a `RequestBuildError` (`INVALID_HEADER_NAME`). The generator makes no such entry: it leaves out the parameter, and the security scheme ([Security](./security.md#requirements-that-name-an-undefined-scheme)).

**The apostrophe.** In a query it is `%27`, as a URL parser writes it, so `request.url` is what `fetch` sends. With `allowReserved` it stays.

**Lone surrogates.** A lone surrogate (an unpaired UTF-16 code unit) has no UTF-8 encoding. Every encoder the builder runs refuses it with a `RequestBuildError` naming the parameter, instead of throwing a bare `URIError` (`encodeURIComponent`) or silently writing U+FFFD (`URLSearchParams`): path, query names and values, a whole query, and form-encoded bodies and parameters. A JSON body writes it as the escape `\ud800`, which is valid JSON, and a multipart part is not checked (`FormData` writes U+FFFD).

## Cookies and `style: cookie`

A cookie parameter without `style: cookie` is serialized as it always was (the default style is `form`): a primitive is `name=value`, an array is comma-joined into one cookie (`color=blue,black,brown`), an empty array is `color=`, and an object is a `RequestBuildError`.

- **A value the `Cookie` header can carry is sent as it is**, `%`, `=`, a comma and U+0080 to U+00FF included: `100%` is `note=100%`.
- **Any other value is percent-encoded** (one with a space, `;`, `"`, `\`, a control character or a character above U+00FF), a `%` in it as `%25`, and each item of an array on its own, joined with raw commas: `a b;c` is `note=a%20b%3Bc`, `50% off` is `note=50%25%20off` and `["a,b", "c d"]` is `note=a%2Cb,c%20d`. Decoded once, it is the value again.
- **A comma before the name of a credential cookie**: some servers split the `Cookie` header at commas too, and would read `x,session=1` as two cookies. When the tool has a credential cookie `session`, such a value is percent-encoded as well: `x%2Csession%3D1`. When the credential is a whole `Cookie` header that is not in the input, its names are not known, and every value with a `name=` behind a comma is.
- **A credential sent as a whole `Cookie` header** (an `apiKey` scheme `in: header` named `Cookie`) stands before the cookies of the parameters, in one header: `session=s1; theme=dark`. `cookies` holds the parameters only. The names in it are the credential's: a cookie parameter of one of them is left out, and an input that chooses one is refused ([Names the input chooses](#names-the-input-chooses)).
- **A server that decodes its cookies** also decodes a value that was sent as it is: it reads `%41` as `A`. Give such a server a value with a `%` already encoded (`%2541`).

`style: cookie` (OpenAPI 3.2) writes name/value pairs separated by `; ` in the `Cookie` header, with each value as given (no percent-encoding). `explode` defaults to `true`:

| Value | `style: cookie` (exploded) | `explode: false` |
| --- | --- | --- |
| primitive | `id=abc` | `id=abc` |
| array | One pair per item with the parameter's name: `color=blue; color=black; color=brown`. An empty array sends no cookie | `RequestBuildError` |
| object | One cookie per property; the parameter's name is not sent: `R=100; G=200; B=150`. An `undefined` property is skipped; `null` or a nested value is a `RequestBuildError` | `RequestBuildError` |

An array or object with `explode: false` has no cookie form: it would need unencoded commas, which the `Cookie` header does not allow. Every name sent is checked as a cookie name (the property names of an exploded object included), and every value must hold only RFC 6265 cookie-octets ([Header and cookie values](#header-and-cookie-values)). The property names of an exploded object come from the input, so they are checked against the cookies the tool reserves ([Names the input chooses](#names-the-input-chooses)). `request.cookies` holds one value per name (the first, for an exploded array); the `Cookie` header carries every pair and is the authoritative form.

```typescript
const generator = await OpenAPIToolGenerator.fromJSON({
  openapi: "3.2.0",
  info: { title: "Cookies", version: "1" },
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/colors": {
      get: {
        operationId: "colors",
        parameters: [
          { name: "id", in: "cookie", style: "cookie", schema: { type: "string" } },
          { name: "color", in: "cookie", style: "cookie", schema: { type: "array", items: { type: "string" } } },
          {
            name: "rgb",
            in: "cookie",
            style: "cookie",
            schema: { type: "object", properties: { R: { type: "integer" }, G: { type: "integer" }, B: { type: "integer" } } },
          },
        ],
        responses: { 200: { description: "ok" } },
      },
    },
  },
});
const [tool] = await generator.generateTools();

const request = buildHttpRequest(tool, {
  id: "abc",
  color: ["blue", "black"],
  rgb: { R: 100, G: 200, B: 150 },
});
request.headers.Cookie; // 'id=abc; color=blue; color=black; R=100; G=200; B=150'
request.cookies; // { id: 'abc', color: 'blue', R: '100', G: '200', B: '150' }
```

## Errors

Every failure is a `RequestBuildError` with a `code`, so a program need not read the message, and a `context` object. A message names the parameter and the kind of its value (`received a string`), never the value, which can be a credential. It shows a long name cut, and control and invisible characters escaped. `context` holds names as they are: escape them before you write them to a log. A code keeps its meaning; a later release can add one, so treat a code you do not know like any other refusal. The type is `RequestBuildErrorCode`.

```typescript
import { RequestBuildError, buildHttpRequest } from "mcp-from-openapi";

try {
  buildHttpRequest(tool, input);
} catch (error) {
  if (error instanceof RequestBuildError && error.code === "MISSING_PARAMETER") {
    askFor(error.context?.["inputKey"]);
  } else throw error;
}
```

| `code` | What was refused |
| --- | --- |
| `INVALID_TOOL` | The tool is not of the shape the generator makes: its metadata, its path, or an entry of its mapper |
| `INVALID_METHOD` | The method is no HTTP token, or is `CONNECT` |
| `INVALID_BASE_URL` | The base URL is not http(s), has no host, is no URL, or has a fragment or a backslash in its host; or it is a server URL of the document with a query, a user name or a password, or one the defaults of its variables make longer than 65,536 characters |
| `UNRESOLVED_SERVER_VARIABLE` | A variable of the server URL has no default |
| `INVALID_MEDIA_TYPE` | The `contentType` of a mapper entry names no media type |
| `INVALID_ENCODING_OBJECT` | An Encoding Object that cannot be read |
| `INVALID_HEADER_NAME`, `INVALID_COOKIE_NAME` | A name that is no token, or a header the HTTP client or a proxy sets |
| `UNSUPPORTED_RUNTIME` | The runtime has no `FormData` or `Blob` |
| `INVALID_INPUT` | The input is not an object, or a value in it throws while it is read (a getter, a proxy) |
| `MISSING_PARAMETER` | A required parameter has no value |
| `UNRESOLVED_PATH_PARAMETER` | A `{name}` of the path has no value |
| `INVALID_PATH` | The path would name another resource: a value that is empty, `.` or `..`, or holds a `/` or `\`. The message shows the template of the path (`context.template`), not the path |
| `UNSUPPORTED_VALUE` | A value its place, `style` or media type has no form for, such as an object where a text goes, a function or a symbol; or a request past one of the [limits](#limits) |
| `UNSUPPORTED_FILE` | A file or bytes where only a text or JSON can be sent |
| `INVALID_JSON` | A value JSON has no text for: a cycle, a BigInt, too deep or too long |
| `INVALID_TEXT` | A text with a lone surrogate |
| `INVALID_HEADER_VALUE`, `INVALID_COOKIE_VALUE` | A character a header or a cookie cannot carry |
| `RESERVED_NAME` | A name in the input that another parameter, field or credential of the tool has, or the query of the path key or of a `baseUrl` |
| `WHOLE_QUERY_CONFLICT` | A credential, or a query in the path key, beside a whole query that is one value |
| `REQUEST_BUILD_FAILED` | An error you made without a code; the library makes none |

Among the refusals: a missing required parameter, `null` where a primitive is needed, an object for a parameter or a form field whose input schema takes none (its properties would become parameters or fields of their own; an empty one makes none and is left out), objects in plain query slots, header injection attempts, invalid cookie names, non-http base URLs, unresolved path placeholders, and the cases below.

- **A method that is not an RFC 9110 token** (empty, or containing a space, CR or LF): `context.method` holds the value. The method comes from a document, so nothing that could end a request line reaches the wire.
- **`CONNECT`**, in any case: it opens a tunnel instead of sending a request, so the builder never sends it. The generator already ignores a `CONNECT` operation (`REFUSED_METHOD`); this guards tools built by hand.
- **An unknown mapper `type`** (anything but `path`, `query`, `header`, `cookie`, `body`), checked before the entry's value is read, so an entry without a value is rejected too. `context` holds `param`, `inputKey` and `location`.
- **A security entry whose `type` is `body` or `path`**: credentials go in a header, the query string or a cookie.
- **A path value that is not one segment**: one with a `/` (unless `allowPathSlashes` is set) or a `\`, or, with `allowPathSlashes`, one with an empty, `.` or `..` segment (also written with `%2e`, or with something after a `;`). The message names the parameter, not the value; `context` holds `param`, `inputKey` and `location`. See [Path values](#path-values).
- **A whole-query entry that is not allowed** (checked first, whatever the input): `wholeQuery` on an entry that is not a non-security `query` entry, a second whole-query entry, one without a media type, or a whole-query entry next to another non-security `query` entry. `context` holds `param`, `inputKey` and `location` (`conflictsWith` for the last).
- **A missing or invalid media type**: a whole-query entry whose `serialization.contentType` is missing or is not a non-empty string (reported whatever the input holds), or a `content` entry whose `serialization.contentType` is not a non-empty string (reported when its value is given). `context` holds `param`, `inputKey` and `location`.
- **A value its media type cannot carry**: an `application/x-www-form-urlencoded` parameter that is not an object, or any other media type given something that is not a string, number, boolean or bigint (`context.contentType` holds the media type).
- **A file or bytes** where a text or JSON is written ([Body media types](#body-media-types)).
- **A base URL that is refused**: `context.baseUrl` holds it as the message shows it, up to its `?` or `#` and with `***` for a user name and a password.
- **A value that is not JSON**: a cycle, a nesting deeper than 1,000 levels, a JSON text longer than V8's maximum string length, a BigInt, a function, a symbol, or whatever a throwing `toJSON`, getter or proxy raises while the value is read (a getter that throws used to escape as its own error; it is a `RequestBuildError` now). `context` holds `param` and `location`.
- **A list with a place left out** (`Array(3)`, `[1, , 2]`) where each item is a text: such a place is read as `undefined`, which has none. A list in a JSON text has `null` there, as `JSON.stringify` writes it.
- **A value that throws while it is read**: `INVALID_INPUT` with the first line of what it throws. `context` holds `param`, `inputKey` and `location`.
- **A credential added to a whole query that has no pairs** (JSON or other media type): `context` holds `param`, `location` and `wholeQuery` (the whole-query parameter's name).
- **A name the input chooses that the tool reserves**: a form whole query, an exploded form object in the query, an exploded `style: cookie` object or a form or multipart field with an Encoding Object that names a credential or a sibling parameter or field, or two cookie objects naming one cookie (`context` holds `param`, `inputKey`, `location`, `name`, `reservedBy`; see [Names the input chooses](#names-the-input-chooses)).
- **An Encoding Object that cannot be applied**: a map or an entry that is not an object, a `style` that is not a string, an `explode` or `allowReserved` that is not a boolean, a `contentType` that names no media type, or `headers` that is not an object (for these, `context` holds `param`, `inputKey`, `location` and `field`); a `deepObject` field that holds an array of objects, or an array item that is an object under any other style; an object under a `contentType` that needs a string (`text/plain`); a part header with an invalid name or value (see [Encoding Objects](#encoding-objects)).
- **A cookie that cannot be sent**: `style: cookie` with `explode: false` for an array or an object (`context.style` is `cookie`), a cookie name that is not an RFC 6265 token, or, for a credential, `style: cookie` and `content` other than a form, a value with a character that kind of cookie cannot carry (including a JSON string or object in a `content` cookie; see [Header and cookie values](#header-and-cookie-values)).
- **A header that cannot be sent**: a name that is not an RFC 7230 token, CR, LF or NUL in the value, or any other character a header value cannot hold (`context.header`).
- **A lone surrogate** in a value or name that is percent-encoded or form-encoded (`context` holds `param` and `location`).

## Security values

Security mapper entries are applied only when a value is present in `input` — pass resolved credentials under the mapper's `inputKey` (e.g. from [SecurityResolver](./security.md)) or leave them out and inject auth in your transport layer. `bearer`/`basic`/`oauth2` schemes get their prefixes automatically (never doubled); structured schemes like digest pass through verbatim — supply the full header value or use [SecurityResolver](./security.md). A credential `in: query` next to a whole-query parameter follows the rules above.

---

**Related:** [Parameter Conflicts](./parameter-conflicts.md) | [Security](./security.md) | [API Reference](./api-reference.md) | [OpenAPI Versions](./openapi-versions.md)
