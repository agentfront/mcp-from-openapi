# Security Policy

`mcp-from-openapi` loads and processes OpenAPI documents — including, by
design, documents you may not fully trust. Security reports are taken
seriously and handled with priority.

## Supported versions

| Version | Supported                |
| ------- | ------------------------ |
| 2.13.x  | ✅                       |
| 2.12.x  | ✅ (security fixes only) |
| < 2.12  | ❌                       |

## Reporting a vulnerability

**Please do not open a public issue for security reports.**

Report vulnerabilities privately via
[GitHub Security Advisories](https://github.com/agentfront/mcp-from-openapi/security/advisories/new)
(preferred), or by email to **info@agentfront.dev** with the subject
`[SECURITY] mcp-from-openapi`.

Please include:

- A description of the vulnerability and its impact
- A minimal reproduction (spec snippet, code, or PoC)
- The affected version(s)

You can expect an acknowledgment within **3 business days** and a triage
verdict within **7 business days**. Confirmed vulnerabilities are fixed in a
patch release with a GitHub advisory (and CVE where applicable) crediting the
reporter, unless anonymity is requested. Please give us reasonable time to
release a fix before public disclosure.

## Scope and hardening posture

Security-relevant surfaces of this library include:

- **SSRF protection** for spec-URL loading and external `$ref` resolution:
  DNS resolution with connection pinning, internal/private address blocking
  (including cloud metadata endpoints), and per-hop redirect re-validation
  (`src/ssrf.ts`). See
  [docs/ssrf-prevention.md](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/ssrf-prevention.md).
- **`secureDefaults: true`** — the recommended one-flag posture when loading
  untrusted specs (redirects off, external `$ref` resolution disabled).
- **Request building** — header/cookie injection guards and RFC 7230/6265
  validation in `buildHttpRequest`.
- **Resource limits** — what a document can make the library read, repeat,
  convert and keep in its tools is bounded by default: `maxSchemaNodes`,
  `maxTotalSchemaNodes` and the limits listed in
  [docs/error-handling.md](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/error-handling.md).
  A document that passes them is refused with an error of the library.
- **Overlay application** — prototype-pollution guards on JSONPath matching
  and merging.

What a document says is written into tool names, descriptions and schemas for
an agent to read. The library escapes what a terminal or a log obeys in its own
messages, and does not judge what a description asks an agent to do: review the
tools of a document you do not trust before an agent gets them.

Prior advisories for this package are listed under
[GitHub advisories](https://github.com/agentfront/mcp-from-openapi/security/advisories)
and on [Snyk](https://security.snyk.io/package/npm/mcp-from-openapi).
