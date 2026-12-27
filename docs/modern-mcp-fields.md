# Modern MCP Fields: \_meta, Icons, Headers & Elicitation

[Home](../README.md) | [Configuration](./configuration.md) | [API Reference](./api-reference.md)

---

The MCP spec arc from 2025-06-18 through 2026-07-28 added client-visible surfaces beyond schemas: namespaced `_meta`, tool icons, and elicitation. This page covers how generated tools carry them — all as pure data; wiring them to a live server is the consumer's job.

## Tool `_meta`

```typescript
const tool = await generator.generateTool('/items', 'get', { emitMeta: true });

tool._meta;
// {
//   'dev.agentfront.openapi/operation': {
//     path: '/items', method: 'get', operationId: 'listItems',
//     tags: ['items'], deprecated: true,
//     specTitle: 'Items API', specVersion: '2.0.0',
//   },
// }
```

With `emitMeta: true`, every tool gets a `dev.agentfront.openapi/operation` entry (reverse-DNS key per MCP `_meta` conventions) carrying the source operation's coordinates — absent fields are elided. Spec authors can add their own entries via the extensions:

```yaml
x-mcp:
  meta: { "com.example/billing-tier": "pro" }
```

Extension-supplied `meta` is emitted **even when `emitMeta` is off**, merged key-by-key with `x-frontmcp.meta` winning over `x-mcp.meta`. Keys under the reserved `dev.agentfront.openapi/` namespace are ignored from extensions — consumers can trust the generated entry's operation coordinates. Pollution-gadget keys (`__proto__`, `constructor`, `prototype`) are stripped recursively. `x-speakeasy-mcp` does not participate (outside its published contract).

A `$ref` inside `meta` is resolved like any other, and the meta is copied once per occurrence of each referenced value (a reference back to an enclosing value is dropped). So the copy is bounded: every value copied from `x-mcp` and `x-frontmcp` meta together counts against [`maxSchemaNodes`](./configuration.md#maxschemanodes), and meta may nest at most 1,000 levels. Past either limit, generating that tool fails with a `SchemaError`; `generateTools()` skips it with a warning.

## Tool icons

```yaml
x-frontmcp:
  icons: [{ src: "https://example.com/invoice.png", mimeType: "image/png", sizes: ["48x48"] }]
```

Icons (MCP spec 2025-11-25: `{ src, mimeType?, sizes? }`) come from `x-frontmcp.icons` or `x-mcp.icons` (later replaces wholesale; malformed entries are dropped, and `src` must be an `https:` or `data:image/...` URI — anything else, `javascript:` included, is rejected; `mimeType` must be a media type and `sizes` short plain texts, or they are left out; a tool has at most 32 icons). With `inheritDocumentIcons: true`, operations without extension icons fall back to the document's `info['x-logo']` (Redoc convention — a URL string or `{ url }` object, same scheme rule) as a single icon on every tool. The fallback is off by default so one logo doesn't silently inflate every tool definition.

Neither `_meta` nor `icons` count toward `estimateToolTokens` — they are client chrome, not model-facing text.

## `x-mcp-header`

`x-mcp-header` is a keyword of the MCP specification (from revision 2026-07-28): a client that speaks this revision over HTTP also sends the value of the input as the header `Mcp-Param-<name>` of its `tools/call` request, so that a proxy can route on it without reading the body. The library writes it on an input that is a header parameter of the API, with the name of that header:

```typescript
tool.inputSchema.properties.headerTrace;
// { type: 'string', 'x-parameter-location': 'header', 'x-mcp-header': 'trace' }
```

The specification makes a client leave out a tool whose declaration breaks a rule, so an input has one only when it keeps them all:

- its `type` is exactly `string`, `integer` or `boolean`: not `number`, a list or an object, not a type list (`['string', 'null']`), and not absent. With `target: 'openai'`, an optional input gets the type `null` too, so only required inputs have one;
- the name is an HTTP token (RFC 9110). Names are unique in any case, as header names are;
- it takes no credential, as every proxy between the client and the server can read the header: not an input of a security scheme (`includeSecurityInInput`), not a header parameter named as the header of an `apiKey` scheme of the document, and not one with `format: password`.

An input without `x-mcp-header` is an input like any other: `buildHttpRequest` sends every header.

**The name of the API's header is in the mapper.** A bridge that builds the API request itself reads it from the mapper entry, which every header input has, credentials included:

```typescript
const headers = tool.mapper.filter((entry) => entry.type === 'header');
// [{ inputKey: 'headerTrace', type: 'header', key: 'trace', ... }]
// inputKey: the input, after a conflict rename; key: the header of the API
```

Only the library writes the keyword: `x-mcp-header` in a schema of the document is removed at every depth of the input schema, and `x-parameter-style`, `x-parameter-explode`, `x-parameter-content-type` and `x-parameter-whole-query` on a parameter's own schema, before the library writes its own, so a document cannot route a query parameter into `Authorization` this way.

## Security elicitation descriptors

```typescript
import { deriveSecurityElicitations } from 'mcp-from-openapi';

const [request] = deriveSecurityElicitations(tool);
// {
//   scheme: 'bearerAuth',
//   message: 'Provide the bearer token for "bearerAuth".',
//   requestedSchema: {
//     type: 'object',
//     properties: { token: { type: 'string', title: 'Token', description: 'HTTP bearer authentication token (JWT).' } },
//     required: ['token'],
//   },
// }
```

`deriveSecurityElicitations(tool)` derives one MCP-elicitation-compatible `{ message, requestedSchema }` descriptor per distinct security scheme, from the mapper's security entries (falling back to `metadata.security`). Shapes per scheme type: basic/digest → `username` + `password`; bearer and other HTTP schemes → `token`; API key → `apiKey`; OAuth2/OIDC → `accessToken` (scopes in the description). Mutual-TLS and custom signature schemes are skipped — they have no elicitable string credential.

The requested schemas are flat string-property objects, as MCP elicitation requires. **Caveat:** the MCP spec advises servers not to elicit secrets over untrusted paths — this function gives you the shape; whether and where to ask is transport policy.

---

**Related:** [Configuration](./configuration.md) | [Annotations & Extensions](./annotations.md) | [Security](./security.md)
