/**
 * The entry point `mcp-from-openapi/request`: what a program that already has
 * the tools needs to call them, without the generator.
 *
 * Nothing here imports a Node module, so a bundle for a browser or a worker
 * needs no settings. A module added to it must keep that: the packaging test
 * bundles this entry for the browser platform and runs it without Node.
 *
 * Each entry point is a bundle of its own. `RequestBuildError` of this one is
 * another class than that of `mcp-from-openapi`, so an `instanceof` needs the
 * one of the entry `buildHttpRequest` comes from.
 *
 * @module
 */
export { buildHttpRequest } from './request-builder';
export type { BuildHttpRequestOptions, BuiltHttpRequest } from './request-builder';
export { toSdkTool } from './sdk';
export type { SdkToolConfig, SdkSchemaWrapper } from './sdk';
export { OpenAPIToolError, RequestBuildError } from './errors';
export type { RequestBuildErrorCode } from './errors';
export type {
  JsonSchema,
  McpOpenAPITool,
  ParameterLocation,
  ParameterMapper,
  SecurityParameterInfo,
  SerializationInfo,
  ServerInfo,
  ToolAnnotations,
  ToolMetadata,
} from './types';
