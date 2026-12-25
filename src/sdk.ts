import { ownProperty } from 'openapi-spec';
import type { JsonSchema, McpOpenAPITool, ToolAnnotations } from './types';
import { classifyMediaType } from './media-type';
import { isErrorStatus, isSuccessStatus } from './response-builder';
import { holdsReferenceOrName, isNarrowerInDraft07 } from './schema-names';

/**
 * A `registerTool`-shaped config for the official MCP TypeScript SDK.
 * `TSchema` is whatever the schema wrapper returns — the raw `JsonSchema`
 * when no wrapper is used, or the SDK's wrapped schema type.
 */
export interface SdkToolConfig<TSchema = JsonSchema> {
  title?: string;
  description: string;
  inputSchema: TSchema;
  outputSchema?: TSchema;
  annotations?: ToolAnnotations;
}

/**
 * Schema wrapper — pass the SDK v2 `fromJsonSchema` here so schemas are
 * advertised verbatim and validated by the SDK's JSON Schema validator. In
 * TypeScript it needs the cast shown at `toSdkTool`: the SDK types JSON Schema
 * differently.
 */
export interface SdkSchemaWrapper<TSchema> {
  fromJsonSchema: (schema: JsonSchema) => TSchema;
}

/** The most characters of JSON an output schema picked from several responses may take: about 10,000 tokens */
const MAX_PICKED_LENGTH = 40_000;

/**
 * Whether `value` takes at most `limit` characters as JSON. It reads no
 * further than that: one long text used many times can add up to a JSON that
 * no string can hold.
 */
function fitsLength(value: unknown, limit: number): boolean {
  let left = limit;
  const pending = [value];
  while (pending.length > 0 && left >= 0) {
    const part = pending.pop();
    if (part === null || typeof part !== 'object') {
      // JSON has no function, symbol or bigint, but a tool built by hand can hold one
      left -= typeof part === 'string' ? JSON.stringify(part).length : String(part).length;
      continue;
    }
    // `[1,2]` and `{"a":1}`: one character to open, and one after each member; `[]` and `{}`: two
    const members = Object.entries(part).filter(([, member]) => member !== undefined);
    left -= members.length === 0 ? 2 : 1;
    for (const [key, member] of members) {
      left -= Array.isArray(part) ? 1 : JSON.stringify(key).length + 2;
      pending.push(member);
    }
  }
  return left >= 0;
}

/**
 * Whether the answer a response describes is always a JSON object. After a
 * redirect it is that of another URL, and a 204 or 205 has no body, also when
 * the document gives it one.
 */
function answersObject(response: unknown): boolean {
  const status = ownProperty(response, 'x-status-code');
  return (
    isSuccessStatus(status) &&
    status !== 204 &&
    status !== 205 &&
    ownProperty(response, 'type') === 'object' &&
    classifyMediaType(ownProperty(response, 'x-content-type')) === 'json'
  );
}

/**
 * The output schema for the SDK: `outputSchema` when it is that of an object,
 * or what the successes of a union of responses say when each is an object.
 * An SDK client refuses any other root, and holds the result of every
 * successful call to the schema, after the request was sent. So a union gives
 * none where a right answer could be refused. Never throws: a stored tool, or
 * one built by hand, can lack `metadata` or hold anything.
 */
function registeredOutputSchema({ outputSchema, metadata }: McpOpenAPITool): JsonSchema | undefined {
  const root = outputSchema as Record<string, unknown> | undefined;
  const status = root?.['x-status-code'];
  if (root?.['type'] === 'object') return isErrorStatus(status) ? undefined : outputSchema;

  // One response has its status at the root, also when its own schema is a union
  const responses = root?.['anyOf'];
  if (!Array.isArray(responses) || status !== undefined) return undefined;
  // An answer to HEAD has no body, and a stream is no object, whatever the schemas say
  const method: unknown = metadata?.method;
  if (typeof method === 'string' && method.toLowerCase() === 'head') return undefined;
  if (metadata?.responseStream !== undefined) return undefined;

  const expected = responses.filter((response) => !isErrorStatus(ownProperty(response, 'x-status-code')));
  if (expected.length === 0 || !expected.every(answersObject)) return undefined;

  const picked: JsonSchema = expected.length === 1 ? expected[0] : { ...outputSchema, type: 'object', anyOf: expected };
  // A client refuses the whole tool list over a reference it cannot follow, or a name that is there twice,
  // and one of SDK v1, which reads draft-07, a right answer to some schemas of OpenAPI 3.1
  const usable = fitsLength(picked, MAX_PICKED_LENGTH) && !holdsReferenceOrName(picked) && !isNarrowerInDraft07(picked);
  return usable ? picked : undefined;
}

export function toSdkTool(tool: McpOpenAPITool): [name: string, config: SdkToolConfig];
export function toSdkTool<TSchema>(
  tool: McpOpenAPITool,
  wrapper: SdkSchemaWrapper<TSchema>,
): [name: string, config: SdkToolConfig<TSchema>];

/**
 * Shape a generated tool for the official MCP TypeScript SDK's
 * `registerTool(name, config, handler)`:
 *
 * ```ts
 * import { toSdkTool, buildHttpRequest } from 'mcp-from-openapi';
 * import { fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server'; // SDK v2
 *
 * for (const tool of await generator.generateTools({ target: 'claude' })) {
 *   const [name, config] = toSdkTool(tool, {
 *     // The two packages type JSON Schema differently, so TypeScript needs the cast
 *     fromJsonSchema: (schema) => fromJsonSchema<Record<string, unknown>>(schema as JsonSchemaType),
 *   });
 *   server.registerTool(name, config, async (input) => {
 *     const request = buildHttpRequest(tool, input);
 *     const response = await fetch(request.url, {
 *       method: request.method,
 *       // JSON where the API has it: an output schema describes the JSON answer
 *       headers: { Accept: 'application/json, *\/*;q=0.8', ...request.headers },
 *       body: request.body as RequestInit['body'],
 *     });
 *     const text = await response.text();
 *     // Without a body (a 204), the status is all there is to tell
 *     const content = [{ type: 'text' as const, text: text || `HTTP ${response.status}` }];
 *     if (!response.ok) return { content, isError: true };
 *     if (!config.outputSchema) return { content };
 *
 *     // A tool with an output schema must return the value the schema describes
 *     const structuredContent = parseBody(text);
 *     const { issues } = await config.outputSchema['~standard'].validate(structuredContent);
 *     if (!issues) return { content, structuredContent };
 *
 *     // The SDK would send its own message instead of the answer. Pass the answer on,
 *     // and say that the request went through, so that the model does not send it again
 *     const note = "The request succeeded, but the answer does not match the tool's output schema:";
 *     return { content: [{ type: 'text', text: note }, ...content], isError: true };
 *   });
 * }
 *
 * // JSON as its value, no body as null, anything else as the text it is
 * function parseBody(text: string) {
 *   if (text === '') return null;
 *   try {
 *     return JSON.parse(text);
 *   } catch {
 *     return text;
 *   }
 * }
 * ```
 *
 * A tool whose config has an `outputSchema` must return `structuredContent`
 * that matches it, or an error result; the SDK refuses anything else. A tool
 * without one returns only text, as above: its answer can be a list or a
 * single value, and older clients accept only an object there.
 *
 * Without a wrapper the config carries raw JSON Schemas — suitable for the
 * low-level v1 `Server` (`tools/list` handlers) or any framework that accepts
 * JSON Schema directly. This library never imports the SDK itself.
 *
 * MCP requires `outputSchema` to be a root `type: 'object'` schema
 * (structured content is an object) — real SDK clients reject listings that
 * violate this. Output schemas with any other root (arrays, scalars) are
 * therefore OMITTED from the SDK config; the full schema remains available on
 * `tool.outputSchema`.
 *
 * So is a schema of an error response alone (its `x-status-code` is an error:
 * the document describes no success, or only a stream): an SDK client checks
 * the results of successful calls against it, and would refuse them all.
 *
 * Of the union of several responses (`includeAllResponses`, the default) the
 * config has the successes: the schema of the only one, or their `anyOf` with
 * `type: 'object'`. The union is OMITTED when a success is no JSON object,
 * when a redirect is described, for a `HEAD` request or a streamed response,
 * and when the schema takes more than 40,000 characters or holds a `$ref`, an
 * `$id`, an anchor, `prefixItems` beside `items`, or `minContains: 0`. An
 * answer that breaks the API's own description is then an error result, as the
 * note in the example says.
 *
 * For a handler that returns only text, leave the output schema out:
 *
 * ```ts
 * const [name, { outputSchema, ...config }] = toSdkTool(tool);
 * ```
 */
export function toSdkTool(
  tool: McpOpenAPITool,
  wrapper?: SdkSchemaWrapper<unknown>,
): [name: string, config: SdkToolConfig<unknown>] {
  const wrapSchema = wrapper?.fromJsonSchema ?? ((schema: JsonSchema) => schema);
  const outputSchema = registeredOutputSchema(tool);

  return [
    tool.name,
    {
      ...(tool.title !== undefined && { title: tool.title }),
      description: tool.description,
      inputSchema: wrapSchema(tool.inputSchema),
      ...(outputSchema !== undefined && { outputSchema: wrapSchema(outputSchema) }),
      ...(tool.annotations !== undefined && { annotations: tool.annotations }),
    },
  ];
}
