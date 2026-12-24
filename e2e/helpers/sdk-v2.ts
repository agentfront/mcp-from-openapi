/**
 * Stand-in for `@modelcontextprotocol/server` (MCP SDK v2), which is not a
 * dependency of this project, for the documented example that imports it:
 * `fromJsonSchema` with the types of 2.6.0 that the example depends on (the
 * JSON Schema type is the same one in SDK v1). It returns a zod schema, a
 * Standard Schema like the one v2 returns, which the `McpServer` of SDK v1
 * takes, so the example runs against a real server.
 */
import { z } from 'zod';
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation/types.js';

export type { JsonSchemaType };

export function fromJsonSchema<T = unknown>(schema: JsonSchemaType): z.ZodType<T, T> {
  return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodType<T, T>;
}
