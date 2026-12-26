// Main exports
export { OpenAPIToolGenerator } from './generator';
export { SchemaBuilder } from './schema-builder';
export type { TruncateDepthOptions } from './schema-builder';
export { ParameterResolver } from './parameter-resolver';
export type { IgnoredParameter } from './parameter-resolver';
export { ResponseBuilder } from './response-builder';
export { Validator } from './validator';
export { SecurityResolver, createSecurityContext } from './security-resolver';
export { BUILTIN_FORMAT_RESOLVERS, resolveSchemaFormats } from './format-resolver';
export { inferAnnotationsFromMethod, extractExtensionOverrides, resolveExtensionEnabled } from './annotations';
export type { ExtensionToolOverrides, ExtensionOverridesOptions } from './annotations';

// TypeScript call-signature emission
export { emitToolTypeScript, toPascalIdentifier } from './type-signature';
export type { ToolTypeScriptInfo, TypeSignatureOptions } from './type-signature';

// Naming presets
export { dottedNaming, CODECALL_RESERVED_NAMESPACES } from './naming-presets';
export type { DottedNamingOptions } from './naming-presets';

// Security elicitation descriptors
export { deriveSecurityElicitations } from './elicitation';
export type { SecurityElicitation, ElicitationField } from './elicitation';

// Arazzo 1.0 workflows
export { fromArazzo } from './arazzo';
export type { FromArazzoOptions, ArazzoGenerateOptions } from './arazzo';
export { parseRuntimeExpression } from './arazzo-expressions';
export type {
  ArazzoDocument,
  ArazzoInfo,
  ArazzoSourceDescription,
  ArazzoWorkflow,
  ArazzoStep,
  ArazzoParameter,
  ArazzoRequestBody,
  ArazzoPayloadReplacement,
  ArazzoCriterion,
  ArazzoCriterionType,
  ArazzoSuccessAction,
  ArazzoFailureAction,
  ArazzoReusableObject,
  ArazzoComponents,
  WorkflowIR,
  WorkflowStepIR,
  OperationStepIR,
  NestedWorkflowStepIR,
  StepOperationIR,
  StepParameterIR,
  StepRequestBodyIR,
  PayloadExpressionIR,
  PayloadReplacementIR,
  CriterionIR,
  ActionIR,
  RuntimeExpressionAST,
  RuntimeExpressionType,
  ExpressionValueIR,
} from './arazzo-types';
export {
  applyClientTarget,
  inlineLocalRefs,
  ensureArrayItems,
  collapseRootCompositions,
  collapseNestedUnions,
  demoteFormats,
  enforceClosedObjects,
  requireAllProperties,
} from './client-targets';
export type { ClientTarget, ClientTargetOptions } from './client-targets';

// Request building
export { buildHttpRequest } from './request-builder';
export type { BuildHttpRequestOptions, BuiltHttpRequest } from './request-builder';

// MCP SDK integration
export { toSdkTool } from './sdk';
export type { SdkToolConfig, SdkSchemaWrapper } from './sdk';

// Context-budget analysis
export { estimateToolTokens, analyzeToolSet } from './token-report';
export type { ToolTokenEstimate, ToolSetReport, AnalyzeToolSetOptions } from './token-report';

// OpenAPI Overlay support
export { applyOverlay } from './overlay';
export type { OverlayDocument, OverlayAction } from './overlay';

// Agent-readiness lint
export { lintDocument } from './lint';
export type { LintResult, LintFinding, LintSeverity } from './lint';

// Agent-readiness score (`generator.score()`)
export { SCORE_RUBRIC_VERSION, SCORE_WEIGHTS } from './score';
export type { ScoreReport, ToolScore, ScoreIssue, ScoreFix, ScoreCategory, ScoreGrade } from './score';
export { compareScores } from './score-changes';
export type { ScoreChange, ScoreChanges } from './score-changes';

// Error exports
export { OpenAPIToolError, LoadError, SsrfError, ParseError, ValidationError, GenerationError, SchemaError, RequestBuildError, OverlayError, ArazzoError } from './errors';
export type { RequestBuildErrorCode } from './errors';

// SSRF protection (shared by spec-URL loading and $ref resolution; usable by
// consumers that fetch spec URLs themselves, e.g. pollers)
export {
  assertUrlSafe,
  safeFetch,
  isBlockedAddress,
  isBlockedHostname,
  decodeIpv4MappedIpv6,
  normalizeSsrfOptions,
  defaultLookup,
  BLOCKED_HOSTNAMES,
} from './ssrf';
export type { ResolvedSsrfOptions, ResolvedAddress, SsrfHostLookup, SafeFetchOptions } from './ssrf';

// Type exports
export type {
  // Main MCP types
  McpOpenAPITool,
  ToolAnnotations,
  ToolIcon,
  ParameterMapper,
  ToolMetadata,
  ResponseHints,
  ResponseStatusRange,
  ResponseStreamInfo,
  FrontMcpExtensionData,
  SerializationInfo,
  SecurityRequirement,
  SecurityParameterInfo,
  ServerInfo,

  // Configuration types
  RefResolutionOptions,
  LoadOptions,
  GenerateOptions,
  SchemaConversionOptions,
  FormatResolver,
  JsonSchema,
  NamingStrategy,
  OperationWithContext,

  // Basic types
  OpenAPIDocument,
  OpenAPIVersion,
  HTTPMethod,
  ParameterLocation,
  AuthType,

  // OpenAPI object types: each a union of the 3.0, 3.1 and 3.2 objects
  OperationObject,
  ParameterObject,
  RequestBodyObject,
  ResponseObject,
  ResponsesObject,
  MediaTypeObject,
  HeaderObject,
  ExampleObject,
  PathItemObject,
  PathsObject,
  ServerObject,
  SecuritySchemeObject,
  ReferenceObject,
  TagObject,
  ExternalDocumentationObject,
  ServerVariableObject,
  EncodingObject,
  SecurityRequirementObject,
  SchemaObject,
  SchemaOrBoolean,

  // Validation types
  ValidationResult,
  ValidationErrorDetail,
  ValidationWarning,
} from './types';

// OpenAPI object types per specification version, under the spec's own names
// (`OAS20.SwaggerObject`, `OAS31.OperationObject`, `OAS32.MediaTypeObject`,
// ...), and the view that reads a spec object's `x-` extensions
export type { OAS20, OAS30, OAS31, OAS32, WithExtensions, ExtensionName } from 'openapi-spec';

// Swagger 2.0 to OpenAPI 3.0: the conversion the generator applies to a 2.0
// document once it is dereferenced, as a standalone function
export { MAX_CONVERSION_ENTRIES, MAX_MEDIA_TYPES_PER_LIST, upgradeSwagger2 } from 'openapi-spec';
export type { UpgradeSwagger2Options, UpgradeSwagger2Result } from 'openapi-spec';

// OpenAPI versions, operations and diagnostics: the declared version of a
// document (`generator.getSpecVersion()`), the walk over a Path Item's
// operations that `generateTools` uses — pass
// `{ layout: resolveOperationLayout(detectSpecVersion(document)) }` to read
// what the declared version defines, as the generator does — and the codes
// and cap of `generator.getDiagnostics()`
export {
  SUPPORTED_SPEC_VERSIONS,
  detectSpecVersion,
  getOperation,
  isStandardMethod,
  listOperations,
  resolveOperationLayout,
} from 'openapi-spec';
export { DIAGNOSTIC_CODES, MAX_DIAGNOSTICS, LEGACY_PATH_KEY_MAX_LENGTH } from './types';
export type { DiagnosticCode } from './types';
export type {
  GetOperationOptions,
  ListOperationsOptions,
  OperationEntry,
  OperationLayout,
  OperationList,
  OperationSource,
  SpecDiagnostic,
  SpecDiagnosticSeverity,
  SpecFamily,
  SpecVersionField,
  SpecVersionInfo,
  SpecVersionStatus,
  StandardMethod,
} from 'openapi-spec';

// Security resolver types
export type {
  SecurityContext,
  ResolvedSecurity,
  DigestAuthCredentials,
  ClientCertificate,
  AWSCredentials,
  SignatureData,
} from './security-resolver';

// Utility exports
export { isReferenceObject, toJsonSchema } from './types';
