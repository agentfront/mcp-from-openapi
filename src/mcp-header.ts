import { isHttpToken, isSpecObject } from 'openapi-spec';
import type { JsonSchema } from './types';

/**
 * The keyword of the MCP specification (from 2026-07-28) that makes a client
 * send an input also as the HTTP header `Mcp-Param-<value>` of its `tools/call`
 * request, for proxies to route on. A client has to leave out a tool with a
 * declaration that breaks one of its rules, so one is written only where it
 * keeps them all. Internal (not part of the public barrel).
 */
export const MCP_HEADER_KEYWORD = 'x-mcp-header';

/** The types an input with a declaration may have: one of them, not a list, and not `number` */
const MCP_HEADER_TYPES: ReadonlySet<unknown> = new Set(['string', 'integer', 'boolean']);

/** Keywords whose value is a map of schemas */
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'] as const;

/** Keywords whose value is a schema or a list of schemas */
const SCHEMA_KEYWORDS = [
  'items',
  'prefixItems',
  'contains',
  'additionalProperties',
  'propertyNames',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'contentSchema',
  'unevaluatedItems',
  'unevaluatedProperties',
] as const;

/**
 * Whether an input with this schema can be declared under this header name.
 * `format: password` marks a secret, and a header is visible to every proxy:
 * the specification asks servers not to declare one.
 */
export function canDeclareMcpHeader(name: unknown, schema: JsonSchema): boolean {
  return isHttpToken(name) && MCP_HEADER_TYPES.has(schema.type) && schema.format !== 'password';
}

/**
 * Removes the declarations a tool must not have, in place: those a client
 * would refuse it for (an input whose type a format resolver changed, or that
 * has the name of another one; anything below an input, which only the
 * document can have written) and those named as one of `credentialHeaders` (in
 * lower case), as every proxy could read the credential.
 * `inputSchema` has to be a tree that shares nothing (`SchemaBuilder.truncateDepth`).
 */
export function removeInvalidMcpHeaders(inputSchema: JsonSchema, credentialHeaders: ReadonlySet<string>): void {
  const names = new Set(credentialHeaders);
  const below: unknown[] = [];
  for (const input of Object.values(inputSchema.properties as Record<string, unknown>)) {
    if (!isSpecObject(input)) continue;
    const name = String(input[MCP_HEADER_KEYWORD]).toLowerCase();
    if (!canDeclareMcpHeader(input[MCP_HEADER_KEYWORD], input) || names.has(name)) delete input[MCP_HEADER_KEYWORD];
    else names.add(name);
    pushSubschemas(input, below);
  }
  while (below.length > 0) {
    const node = below.pop();
    if (!isSpecObject(node)) continue;
    delete node[MCP_HEADER_KEYWORD];
    pushSubschemas(node, below);
  }
}

/** Only where a schema is: a property can be called `x-mcp-header`, and a `default` or an example can hold one */
function pushSubschemas(node: Record<string, unknown>, target: unknown[]): void {
  for (const keyword of SCHEMA_MAP_KEYWORDS) {
    const map = node[keyword];
    if (isSpecObject(map)) for (const schema of Object.values(map)) target.push(schema);
  }
  for (const keyword of SCHEMA_KEYWORDS) {
    const value = node[keyword];
    if (Array.isArray(value)) for (const schema of value) target.push(schema);
    else target.push(value);
  }
}
