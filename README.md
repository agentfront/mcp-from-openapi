# mcp-from-openapi

> Convert Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2 specifications into MCP tool definitions with automatic parameter conflict resolution

[![npm version](https://img.shields.io/npm/v/mcp-from-openapi.svg)](https://www.npmjs.com/package/mcp-from-openapi)
[![npm downloads](https://img.shields.io/npm/dm/mcp-from-openapi.svg)](https://www.npmjs.com/package/mcp-from-openapi)
[![CI](https://github.com/agentfront/mcp-from-openapi/actions/workflows/push.yml/badge.svg)](https://github.com/agentfront/mcp-from-openapi/actions/workflows/push.yml)
[![coverage](https://img.shields.io/badge/coverage-100%25-brightgreen.svg)](https://github.com/agentfront/mcp-from-openapi/actions/workflows/push.yml)
[![CodeQL](https://github.com/agentfront/mcp-from-openapi/actions/workflows/codeql.yml/badge.svg)](https://github.com/agentfront/mcp-from-openapi/actions/workflows/codeql.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-yellow.svg)](https://opensource.org/license/apache-2-0)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)
[![node](https://img.shields.io/node/v/mcp-from-openapi.svg)](https://nodejs.org/)
[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/frontegg-david/badge.svg)](https://hub.xerj.org/contributors/frontegg-david)

## What This Solves

When converting OpenAPI specs to MCP tools, you hit **parameter conflicts** -- the same name appears in different locations (path, query, body). This library resolves them automatically and gives you an **explicit mapper** for building HTTP requests.

**The Problem:**

```yaml
paths:
  /users/{id}:
    post:
      parameters:
        - name: id # path
          in: path
      requestBody:
        content:
          application/json:
            schema:
              properties:
                id: # body -- CONFLICT!
                  type: string
```

**The Solution:**

```typescript
{
  inputSchema: {
    properties: {
      pathId: { type: "string" },    // Automatically renamed
      bodyId: { type: "string" }     // Automatically renamed
    }
  },
  mapper: [
    { inputKey: "pathId", type: "path", key: "id" },
    { inputKey: "bodyId", type: "body", key: "id" }
  ]
}
```

Now you know exactly how to build the HTTP request.

## Features

- **Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2** -- Validated with the rules of the version a document declares. From 3.2: the `query` operation and `additionalOperations` methods, `in: querystring` whole-query parameters, `style: cookie`, streamed responses (`itemSchema`), `$self`, and security schemes named by URI; what the library skips or ignores is recorded in `getDiagnostics()` instead of dropped. A Swagger 2.0 document is converted to OpenAPI 3.0 (`upgradeSwagger2`, also exported) and its tools are generated from the conversion, with what could not be carried over exactly recorded the same way. The OpenAPI types, version rules and the converter come from [`openapi-spec`](https://github.com/agentfront/openapi-spec), which is checked every week against the official OpenAPI schemas
- **Built-in Request Builder** -- `buildHttpRequest()` applies the full OpenAPI serialization table (form/deepObject/pipeDelimited queries, label/matrix paths, `content` parameters, per-field Encoding Objects in form and multipart bodies, `allowReserved` that never lets a value add a query pair, OpenAPI 3.2 whole-query (`in: querystring`) and `style: cookie`, multipart, binary, `wholeBody`) so you never hand-write request assembly
- **Client Compatibility Targets** -- `target: 'claude' | 'openai' | 'gemini' | 'strict'` emits schemas each client actually accepts (inlined refs, closed objects, collapsed unions, demoted formats)
- **Context-Budget Reports** -- `analyzeToolSet()` estimates the token bill per tool and warns at the thresholds where agent accuracy degrades
- **Score** -- [`generator.score()`](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/score.md) rates how well an agent can use the tools of an API, from 0 to 100, says what each issue costs, ranks what to fix first, and tells after a change what is new, solved or still open
- **Overlays & Lint** -- apply [OpenAPI Overlay](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/curation.md) curation files at load time; `lint()` flags the spec gaps that hurt tool-calling accuracy
- **Curation-Grade Filtering** -- Filter by tag, method, path glob (`/admin/**`), operationId, a `readOnlyOnly` safety switch, and `x-mcp` extension flags with root < path < operation precedence
- **Smart Parameter Handling** -- Automatic conflict detection and resolution across path, query, header, cookie, and body; an operation-level parameter overrides a path-level one with the same name and location; `allOf` bodies flatten, union and binary bodies map cleanly (`wholeBody`, `binary` markers)
- **Complete Schemas** -- Input schema combines all parameters; output schema from responses (with anyOf unions); streamed responses (`itemSchema`) reported in `metadata.responseStream`; clean JSON Schema 2020-12 output (`nullable` unions, normalized `examples`)
- **MCP-Native Tools** -- `title` and tool `annotations` (readOnly/destructive/idempotent hints) inferred from HTTP semantics, overridable via the `x-mcp` extension family; spec-compliant tool names (64-char cap, stable hash truncation, collision dedup); deterministic tool ordering for prompt-cache friendliness; `toSdkTool()` for one-line SDK registration
- **Security Resolution** -- Framework-agnostic auth for Bearer, Basic, Digest, API Key, OAuth2, OpenID, mTLS, HMAC, AWS Sig V4; per-scheme `includeSecurityInInput`
- **SSRF Prevention** -- Blocks internal IPs, localhost, and cloud metadata endpoints by default during `$ref` resolution; one-flag `secureDefaults` posture for untrusted specs; a documented trust model for what a spec can make the library read
- **Multiple Input Sources** -- Load from URL, file, YAML string, or JSON object; multi-file specs resolve relative `$ref`s against where the document was loaded from (URL, file or `documentUri`)
- **Rich Metadata** -- Authentication, servers, tags, deprecation, external docs, `x-frontmcp` extension
- **Production Ready** -- Full TypeScript support, validation, structured errors, 100% test coverage (enforced)
- **Runtime Agnostic** -- Works on Node and V8 isolates (Cloudflare Workers) alike. On Workers, documents are read with `fetch`: with `nodejs_compat`, the addresses of a host name are checked before the request, but the connection [is not pinned to them](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/ssrf-prevention.md)

## Installation

```bash
npm install mcp-from-openapi
# or
yarn add mcp-from-openapi
# or
pnpm add mcp-from-openapi
```

## Quick Start

```typescript
import { OpenAPIToolGenerator } from "mcp-from-openapi";

// Load an OpenAPI spec
const generator = await OpenAPIToolGenerator.fromURL(
  "https://api.example.com/openapi.json",
);

// Generate MCP tools
const tools = await generator.generateTools();

// Each tool has everything you need
tools.forEach((tool) => {
  console.log(tool.name); // "createUser"
  console.log(tool.title); // "Create a user" (from summary/extensions)
  console.log(tool.annotations); // { readOnlyHint: false, destructiveHint: true, ... }
  console.log(tool.inputSchema); // Combined schema for all params
  console.log(tool.outputSchema); // Response schema
  console.log(tool.mapper); // How to build the HTTP request
  console.log(tool.metadata); // Auth, servers, tags, etc.
});
```

## Building Requests

`buildHttpRequest()` turns a tool plus input values into a ready-to-send request — style/explode serialization, deepObject queries, multipart, binary, and `wholeBody` handled correctly:

```typescript
import { buildHttpRequest } from "mcp-from-openapi";

const request = buildHttpRequest(tool, { id: "42", filter: { tag: "news" } });
// { url: 'https://api.example.com/users/42?filter%5Btag%5D=news',
//   method: 'GET', headers: {...}, body: undefined, ... }

await fetch(request.url, {
  method: request.method,
  headers: request.headers,
  body: request.body as BodyInit,
  redirect: "manual", // a redirect can lead to another host, which must not get the credentials
});
```

In a browser or a worker, import `buildHttpRequest` and `toSdkTool` from `mcp-from-openapi/request`: that entry point has no Node imports, so a bundler needs no settings.

The `mapper` array stays public for anyone who needs custom request assembly — see [Request Builder](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/request-builder.md) and [Parameter Conflicts](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/parameter-conflicts.md) for its contract.

## Serving with the Official MCP SDK

```typescript
import { toSdkTool, buildHttpRequest } from "mcp-from-openapi";
import {
  fromJsonSchema,
  type JsonSchemaType,
} from "@modelcontextprotocol/server"; // SDK v2

for (const tool of await generator.generateTools({ target: "claude" })) {
  const [name, config] = toSdkTool(tool, {
    // The two packages type JSON Schema differently, so TypeScript needs the cast
    fromJsonSchema: (schema) =>
      fromJsonSchema<Record<string, unknown>>(schema as JsonSchemaType),
  });
  server.registerTool(name, config, async (input) => {
    const request = buildHttpRequest(tool, input);
    const response = await fetch(request.url, {
      method: request.method,
      // JSON where the API has it: an output schema describes the JSON answer
      headers: { Accept: "application/json, */*;q=0.8", ...request.headers },
      body: request.body as RequestInit["body"],
      redirect: "manual",
    });
    const text = await response.text();
    // Without a body (a 204), the status is all there is to tell
    const content = [
      { type: "text" as const, text: text || `HTTP ${response.status}` },
    ];
    if (!response.ok) return { content, isError: true };
    if (!config.outputSchema) return { content };

    // A tool with an output schema must return the value the schema describes
    const structuredContent = parseBody(text);
    const { issues } =
      await config.outputSchema["~standard"].validate(structuredContent);
    if (!issues) return { content, structuredContent };

    // The SDK would send its own message instead of the answer. Pass the answer on,
    // and say that the request went through, so that the model does not send it again
    const note =
      "The request succeeded, but the answer does not match the tool's output schema:";
    return {
      content: [{ type: "text", text: note }, ...content],
      isError: true,
    };
  });
}

// JSON as its value, no body as null, anything else as the text it is
function parseBody(text: string) {
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
```

A tool whose `config` has an output schema must return `structuredContent` that matches it. A tool without one returns only text: its answer can be a list or a single value, and older MCP clients accept nothing but an object as `structuredContent`.

For a server that also sends credentials, see the [quickstart-mcp-server example](https://github.com/agentfront/mcp-from-openapi/tree/main/examples/quickstart-mcp-server).

## Documentation

| Document                                                                                                    | Description                                                       |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [Getting Started](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/getting-started.md)         | Loading specs (multi-file included), generating tools, building requests |
| [Configuration](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/configuration.md)             | LoadOptions, GenerateOptions, RefResolutionOptions                |
| [OpenAPI Versions](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/openapi-versions.md)       | Supported versions, Swagger 2.0 conversion, OpenAPI 3.2 features, diagnostics, known gaps |
| [Parameter Conflicts](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/parameter-conflicts.md) | How conflict detection and resolution works                       |
| [Request Builder](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/request-builder.md)         | `buildHttpRequest` — full OpenAPI parameter serialization         |
| [Client Targets](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/client-targets.md)           | Per-client schema dialects (Claude, OpenAI, Gemini)               |
| [Curation](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/curation.md)                       | Token budgets, overlays, lint, trimming, response hints           |
| [Score](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/score.md)                             | How well an agent can use the tools, and what to fix first        |
| [Type Signatures](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/type-signatures.md)         | TypeScript call contracts for code-execution surfaces             |
| [Modern MCP Fields](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/modern-mcp-fields.md)     | Tool `_meta`, icons, `x-mcp-header`, elicitation descriptors      |
| [Arazzo Workflows](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/arazzo.md)                 | fromArazzo() — Arazzo 1.0 workflows as consolidated MCP tools     |
| [Tested Examples](https://github.com/agentfront/mcp-from-openapi/tree/main/examples)                        | Runnable examples, each executed as an e2e test on every CI run   |
| [Response Schemas](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/response-schemas.md)       | Output schemas, status codes, anyOf unions, streamed responses    |
| [Annotations & Extensions](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/annotations.md)    | Tool title, annotation inference, `x-mcp` extension family        |
| [Security](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/security.md)                       | SecurityResolver, all auth types, custom resolvers                |
| [SSRF Prevention](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/ssrf-prevention.md)         | Ref resolution security, base URIs and `$self`, trust model       |
| [Format Resolution](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/FORMAT_RESOLUTION.md)     | Format-to-schema enrichment (uuid, date-time, email, int32, etc.) |
| [Naming Strategies](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/naming-strategies.md)     | Custom tool naming and conflict resolvers                         |
| [SchemaBuilder](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/schema-builder.md)            | JSON Schema utility methods                                       |
| [Error Handling](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/error-handling.md)           | Error classes, context, and patterns                              |
| [x-frontmcp Extension](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/x-frontmcp.md)         | Custom OpenAPI extension for MCP annotations                      |
| [API Reference](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/api-reference.md)             | Complete types, interfaces, and exports                           |
| [Examples](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/examples.md)                       | MCP server, Zod, filtering, security, and more                    |
| [Architecture](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/architecture.md)               | System overview, data flow, design patterns                       |
| [Maintaining OpenAPI Support](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/maintaining-openapi-support.md) | For maintainers: adding a version, moving the pinned official sources |
| [Releasing](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/releasing.md) | For maintainers: the release pull request flow and the npm and repository settings it needs |

## Requirements

- Node.js >= 22.19.0
- TypeScript >= 5.0 (for TypeScript users)
- Peer dependency: `zod@^4.0.0`

## Contributing

Contributions are welcome! Start with the
[contributing guide](https://github.com/agentfront/mcp-from-openapi/blob/main/CONTRIBUTING.md);
this project follows the
[Contributor Covenant](https://github.com/agentfront/mcp-from-openapi/blob/main/CODE_OF_CONDUCT.md).
Bug reports and feature requests go through the
[issue templates](https://github.com/agentfront/mcp-from-openapi/issues/new/choose).

## Security

Report vulnerabilities privately — see the
[security policy](https://github.com/agentfront/mcp-from-openapi/blob/main/SECURITY.md).
When loading untrusted specs, use `secureDefaults: true`, and do not allow
the `file` protocol in `refResolution.allowedProtocols` for a spec you do not
control: it lets the spec read any local file the process can read (see the
[trust model](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/ssrf-prevention.md#trust-model)).

## Related Projects

- [openapi-spec](https://github.com/agentfront/openapi-spec) -- the OpenAPI types, version rules and Swagger 2.0 converter this library is built on
- [FrontMCP](https://github.com/agentfront/frontmcp) -- the TypeScript framework for MCP servers, whose OpenAPI adapter uses this library
- [Model Context Protocol](https://modelcontextprotocol.io/)
- [OpenAPI Specification](https://www.openapis.org/)

## License

[Apache 2.0](https://github.com/agentfront/mcp-from-openapi/blob/main/LICENSE)
