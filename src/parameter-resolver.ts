import type { JSONSchema } from 'zod/v4/core';

/** JSON Schema type from Zod v4 */
type JsonSchema = JSONSchema.JSONSchema;
import type {
  ParameterMapper,
  ParameterObject,
  RequestBodyObject,
  MediaTypeObject,
  NamingStrategy,
  ParameterLocation,
  SchemaOrBoolean,
  ReferenceObject,
  SecurityRequirement,
  SecurityParameterInfo,
  SecuritySchemeObject,
  SchemaConversionOptions,
} from './types';
import { conversionOf, toJsonSchema, isReferenceObject, isPresentSchema } from './types';
import {
  describeValue,
  diagnosticKey,
  isSpecObject,
  ownProperty,
  readParameterName,
  setOwnProperty,
  withTextName,
} from 'openapi-spec';
import { GenerationError } from './errors';
import { classifyBodyMediaType, classifyMediaType, isXmlMediaType, mediaTypeEssence } from './media-type';
import { describedMediaTypes, preferredMediaType, requestBodySchema } from './media-type-schema';
import { canDeclareMcpHeader, MCP_HEADER_KEYWORD } from './mcp-header';
import { MarkedValues, recordLostExamples } from './marked-values';
import { undescribed } from './reference-sites';
import { rememberLost, withLost } from './schema-keywords';

/**
 * The media type of a `content` map that is read: the preferred one
 * (`preferredMediaType`); `undefined` for an empty map.
 *
 * When that is XML, which `buildHttpRequest` cannot write (it sends an object
 * as JSON text), a JSON media type written in another way than
 * `application/json` comes before it: with parameters
 * (`application/json; charset=utf-8`), in another case, or with the `+json`
 * suffix (`application/vnd.api+json`), as `classifyMediaType` reads them, the
 * first in document order. A range (`application/*+json`) names no media type
 * to send. Internal (not part of the public barrel).
 */
export function selectRequestMediaType(content: Record<string, unknown>): string | undefined {
  const selected = preferredMediaType(content);
  if (selected === undefined || !isXmlMediaType(selected)) return selected;
  const isJson = (name: string) => isJsonMediaType(name) && !mediaTypeEssence(name).includes('*');
  return Object.keys(content).find((name) => isJson(name) && ownProperty(content, name)) ?? selected;
}

/** Whether `fetch` refuses a request of this method that has a body. Internal. */
export function refusesBody(method: string): boolean {
  return method === 'get' || method === 'head';
}

/**
 * The media type of a request body's `content` that a tool reads: the one
 * `selectRequestMediaType` picks of those with a schema
 * (`describedMediaTypes`), and for GET and HEAD the preferred one of all, XML
 * before `application/hal+json` too (see `requestBodyInput` in the generator). Internal.
 */
export function requestBodyMediaType(method: string, content: Record<string, unknown>): string | undefined {
  return refusesBody(method) ? preferredMediaType(content) : selectRequestMediaType(describedMediaTypes(content));
}

/**
 * A parameter's `content`, as generation reads it:
 *
 * - `absent`: no `content` (missing, or `null`);
 * - `invalid`: `content` is not a map (a string, an array, ...);
 * - `empty`: a map without any media type;
 * - `media`: the media type read — the only one or, of several (`count` > 1,
 *   which OpenAPI forbids), the one `selectRequestMediaType` picks — with its
 *   Media Type Object (`undefined` when that is not an object).
 */
export type ParameterContent =
  | { kind: 'absent' }
  | { kind: 'invalid'; value: unknown }
  | { kind: 'empty' }
  | { kind: 'media'; mediaType: string; media: Record<string, unknown> | undefined; count: number };

/** Reads a parameter's `content` (see `ParameterContent`). Internal. */
export function readParameterContent(parameter: unknown): ParameterContent {
  const content = ownProperty(parameter, 'content');
  if (content === undefined || content === null) return { kind: 'absent' };
  if (!isSpecObject(content)) return { kind: 'invalid', value: content };
  const count = Object.keys(content).length;
  if (count === 0) return { kind: 'empty' };
  const mediaType = selectRequestMediaType(content)!;
  const media = ownProperty(content, mediaType);
  return { kind: 'media', mediaType, media: isSpecObject(media) ? media : undefined, count };
}

/** A parameter of a path item's (`path`) or an operation's (`operation`) `parameters`, at `index`. */
export interface ParameterSlot {
  parameter: unknown;
  level: 'path' | 'operation';
  index: number;
}

/** A querystring rule an operation's parameters break (OpenAPI 3.2 `in: querystring`). */
export interface QuerystringProblem {
  code: 'MULTIPLE_QUERYSTRING_PARAMETERS' | 'QUERYSTRING_WITH_QUERY_PARAMETERS' | 'QUERYSTRING_PARAMETER_WITHOUT_CONTENT';
  /**
   * The parameter concerned: the second querystring parameter, or the only
   * one (with query parameters, or without usable `content`)
   */
  slot: ParameterSlot;
  /** How many querystring parameters apply */
  querystrings: number;
}

/** How an operation's parameters combine with its path item's. Internal. */
export interface ParameterAnalysis {
  /**
   * The parameters that apply, in order: the path item's that the operation
   * does not override, then the operation's. An operation-level parameter
   * overrides a path-level one with the same `name` and `in` (OpenAPI
   * Operation Object `parameters`), and within one list the last of several
   * with the same `name` and `in` is kept. Header names match in any case
   * (`X-Id` and `x-id`), so the operation's spelling is the one sent. A
   * parameter without a string
   * `name` and `in` (a Reference Object left by `dereference: false`, a
   * malformed entry) is never merged: it is kept where it is.
   */
  effective: ParameterSlot[];
  /** Each parameter dropped because a later one in its own list has the same `name` and `in`. */
  duplicates: Array<{ dropped: ParameterSlot; kept: ParameterSlot }>;
  /** The querystring rule the parameters that apply break, if any. */
  querystring?: QuerystringProblem;
}

/** A name and location up to this long are their own identity; JSON text, that of a longer one, begins with no digit */
const LONGEST_PLAIN_IDENTITY = 200;

/**
 * The identity of a parameter (`name` and `in`), bounded in length;
 * `undefined` when it has none. A header name is compared without regard to
 * case, as HTTP header names are case-insensitive (RFC 9110 section 5.1):
 * `X-Id` and `x-id` are one header. Internal.
 */
export function parameterIdentity(parameter: unknown): string | undefined {
  if (!isSpecObject(parameter) || isReferenceObject(parameter)) return undefined;
  const name = parameter['name'];
  const location = parameter['in'];
  if (typeof name !== 'string' || typeof location !== 'string') return undefined;
  const key = location === 'header' ? name.toLowerCase() : name;
  if (key.length + location.length <= LONGEST_PLAIN_IDENTITY) return `${location.length} ${location}${key}`;
  // Bounded: a set of long strings of one length hashes into one bucket
  return diagnosticKey({ severity: 'info', code: '', message: JSON.stringify([location, key]) });
}

/**
 * Whether a media type is JSON: `application/json`, or `application/` + one or
 * more characters + `+json` (`application/problem+json`), parameters and case
 * ignored. `text/json` is not: the same rule `buildHttpRequest` writes JSON
 * text by (`classifyMediaType`). Internal.
 */
export function isJsonMediaType(mediaType: string): boolean {
  return classifyMediaType(mediaType) === 'json';
}

/**
 * The input schema of a parameter defined with `content` whose media type
 * declares no schema, by the media type's class (`classifyMediaType`, which
 * `buildHttpRequest` serializes by): unconstrained (`{}`) for JSON, whose text
 * can encode any value; an object for a form, which is built from one; a
 * string otherwise, as the value is sent as written.
 */
function schemaWithoutMediaSchema(mediaType: string): JsonSchema {
  switch (classifyMediaType(mediaType)) {
    case 'json':
      return {};
    case 'form':
      return { type: 'object' };
    default:
      return { type: 'string' };
  }
}

/**
 * What a `content` parameter's value becomes when its media type declares no
 * schema, for a diagnostic: the reading `schemaWithoutMediaSchema` gives.
 * Internal.
 */
export function describeContentWithoutSchema(mediaType: string): string {
  switch (classifyMediaType(mediaType)) {
    case 'json':
      return 'the value is unconstrained';
    case 'form':
      return 'the value is read as an object';
    default:
      return 'the value is read as a string';
  }
}

/** A parameter's `in`, when it is a Parameter Object. */
function parameterLocation(parameter: unknown): unknown {
  return isSpecObject(parameter) && !isReferenceObject(parameter) ? parameter['in'] : undefined;
}

/**
 * Combines a path item's parameters with an operation's (see
 * `ParameterAnalysis`). Shared by the resolver and the generator, which reads
 * the lists as the document holds them to point its diagnostics at them.
 * Internal.
 */
export function analyzeParameters(pathLevel: Iterable<unknown>, operationLevel: Iterable<unknown>): ParameterAnalysis {
  const slots: ParameterSlot[] = [];
  let index = 0;
  for (const parameter of pathLevel) slots.push({ parameter, level: 'path', index: index++ });
  index = 0;
  for (const parameter of operationLevel) slots.push({ parameter, level: 'operation', index: index++ });

  // The last slot of each identity is the one that applies
  const identities = slots.map((slot) => parameterIdentity(slot.parameter));
  const last = new Map<string, number>();
  identities.forEach((identity, position) => {
    if (identity !== undefined) last.set(identity, position);
  });
  const lastInLevel = new Map<string, number>();
  const effective: ParameterSlot[] = [];
  const duplicates: ParameterAnalysis['duplicates'] = [];
  // Backwards, so a duplicate finds the later slot of its own list that replaces it
  for (let position = slots.length - 1; position >= 0; position--) {
    const slot = slots[position];
    const identity = identities[position];
    if (identity === undefined || last.get(identity) === position) {
      effective.push(slot);
      if (identity !== undefined) lastInLevel.set(`${slot.level}:${identity}`, position);
      continue;
    }
    const sameLevel = lastInLevel.get(`${slot.level}:${identity}`);
    if (sameLevel !== undefined) {
      duplicates.push({ dropped: slot, kept: slots[sameLevel] });
    } else {
      // Overridden by the operation; a path-level duplicate before it is reported against this one
      lastInLevel.set(`${slot.level}:${identity}`, position);
    }
  }
  effective.reverse();
  duplicates.reverse();

  return { effective, duplicates, querystring: querystringProblem(effective) };
}

/**
 * The OpenAPI 3.2 rules on `in: querystring`, over the parameters that
 * apply: at most one, never together with `in: query` parameters, and
 * defined with `content` (a media type). A mapper breaking one could not be
 * serialized.
 */
function querystringProblem(effective: ParameterSlot[]): QuerystringProblem | undefined {
  const querystrings = effective.filter((slot) => parameterLocation(slot.parameter) === 'querystring');
  if (querystrings.length === 0) return undefined;
  const count = querystrings.length;
  if (count > 1) return { code: 'MULTIPLE_QUERYSTRING_PARAMETERS', slot: querystrings[1], querystrings: count };
  if (effective.some((slot) => parameterLocation(slot.parameter) === 'query')) {
    return { code: 'QUERYSTRING_WITH_QUERY_PARAMETERS', slot: querystrings[0], querystrings: count };
  }
  if (readParameterContent(querystrings[0].parameter).kind !== 'media') {
    return { code: 'QUERYSTRING_PARAMETER_WITHOUT_CONTENT', slot: querystrings[0], querystrings: count };
  }
  return undefined;
}

/**
 * Options controlling parameter resolution behavior
 */
export interface ParameterResolverOptions {
  /**
   * Include parameter-level and media-type-level example(s) in the
   * generated input schema (as JSON Schema `examples` arrays).
   */
  includeExamples?: boolean;

  /**
   * Limits for converting parameter and request-body schemas (see
   * `SchemaConversionOptions`). `OpenAPIToolGenerator` sets them from
   * `maxSchemaDepth` / `maxSchemaNodes`; unbounded when omitted.
   */
  schemaConversion?: SchemaConversionOptions;
}

/**
 * Resolves parameters and handles naming conflicts
 */
export class ParameterResolver {
  private namingStrategy: NamingStrategy & { conflictResolver: NonNullable<NamingStrategy['conflictResolver']> };
  private includeExamples: boolean;
  private schemaConversion: SchemaConversionOptions;

  constructor(namingStrategy?: NamingStrategy, options?: ParameterResolverOptions) {
    this.namingStrategy = {
      ...namingStrategy,
      // Bind a supplied resolver to its own strategy object so class-based
      // strategies keep their `this` (we invoke it off a spread clone).
      conflictResolver: namingStrategy?.conflictResolver
        ? namingStrategy.conflictResolver.bind(namingStrategy)
        : this.defaultConflictResolver,
    };
    this.includeExamples = options?.includeExamples ?? false;
    this.schemaConversion = options?.schemaConversion ?? {};
  }

  /**
   * Default conflict resolver: prefix with location
   */
  private defaultConflictResolver(paramName: string, location: ParameterLocation, index: number): string {
    const locationPrefix = {
      path: 'path',
      query: 'query',
      header: 'header',
      cookie: 'cookie',
      body: 'body',
    }[location];

    return `${locationPrefix}${paramName.charAt(0).toUpperCase()}${paramName.slice(1)}`;
  }

  /**
   * Resolve all parameters for an operation.
   *
   * - The operation's parameters are merged with the path item's
   *   (`pathParameters`): an operation-level parameter overrides the
   *   path-level one with the same `name` and `in` (a header name in any
   *   case), and of several with the same `name` and `in` in one list the
   *   last is used (see `analyzeParameters`). Parameters with one name in
   *   different locations all stay, their input keys renamed by the naming
   *   strategy's `conflictResolver`.
   * - A parameter defined with `content` (a media type) instead of `schema`
   *   takes its input schema from the media type's `schema`; when the media
   *   type has none, it is unconstrained for a JSON media type
   *   (`application/json`, `application/*+json`), an object for
   *   `application/x-www-form-urlencoded` and a string otherwise (the
   *   classes `classifyMediaType` gives, which `buildHttpRequest`
   *   serializes by). Its mapper entry carries
   *   `serialization.contentType` (and the media type's `encoding`) and no
   *   `style` / `explode` / `allowReserved`. Its input property is annotated
   *   `x-parameter-content-type: <media type>`. A parameter with both keeps
   *   reading `schema`.
   * - An OpenAPI 3.2 `in: querystring` parameter becomes a `type: 'query'`
   *   mapper entry with `wholeQuery: true` (its value is the whole query
   *   string, serialized in its `content` media type); its input property is
   *   annotated `x-parameter-location: 'query'` and
   *   `x-parameter-whole-query: true`.
   * - `securityAlternatives`, when given, are the Security Requirement
   *   objects `securityRequirements` lists the schemes of. With more than
   *   one, they are a choice: each credential entry names the alternatives
   *   that need it (`security.alternatives`, `security.optional` when one
   *   is empty) and is not required, nor is its input.
   * - A number or boolean parameter `name` is read as its text.
   *
   * @throws GenerationError when the parameters break a querystring rule:
   *   more than one `in: querystring`, one together with `in: query`
   *   parameters, or one without `content`, or when a parameter has no name
   *   (absent, empty, an object or an array; `OpenAPIToolGenerator` skips
   *   such an operation with a diagnostic before calling this)
   */
  resolve(
    operation: any,
    pathParameters?: ParameterObject[],
    securityRequirements?: SecurityRequirement[],
    includeSecurityInInput?: boolean | string[],
    securityAlternatives?: SecurityRequirement[][],
  ): {
    inputSchema: JsonSchema;
    mapper: ParameterMapper[];
    /** Parameters left out of the tool, and why */
    ignored: IgnoredParameter[];
  } {
    const analysis = analyzeParameters(
      (pathParameters ?? []).map(withTextName),
      (operation.parameters ?? []).map(withTextName),
    );
    if (analysis.querystring) {
      const { code, querystrings } = analysis.querystring;
      throw new GenerationError(
        `The parameters break an OpenAPI rule on in: querystring (${code}; ${querystrings} querystring ` +
          `parameter(s)): at most one, never with in: query parameters, and defined with content`,
        { code },
      );
    }

    const requestBody = operation.requestBody as RequestBodyObject | undefined;

    const credentials = this.securityEntries(
      securityRequirements ?? [],
      includeSecurityInInput ?? false,
      securityAlternatives ?? [],
    );
    const credentialWireNames = new Set(credentials.map(({ entry }) => wireName(entry.type, entry.key)));
    const ignored: IgnoredParameter[] = [];

    // Collect all parameter names and detect conflicts
    const parametersByName = new Map<string, ParameterInfo[]>();

    // Process standard parameters
    for (const { parameter } of analysis.effective) {
      const param = parameter as ParameterObject;
      if (!isReferenceObject(param) && readParameterName(param.name).kind === 'invalid') {
        const found = describeValue(param.name);
        throw new GenerationError(`A parameter's name must be a non-empty string, found ${found}`, {
          code: 'INVALID_PARAMETER_NAME',
        });
      }
      if (param.in === 'header' && isIgnoredHeaderParameter(param.name)) {
        ignored.push({ name: param.name, in: param.in, reason: 'the HTTP client, a credential or a proxy sets this header' });
        continue;
      }
      if (credentialWireNames.has(wireName(param.in, param.name))) {
        ignored.push({ name: param.name, in: param.in, reason: 'a credential of the operation is sent there' });
        continue;
      }
      const info = this.parameterInfo(param);

      if (!parametersByName.has(param.name)) {
        parametersByName.set(param.name, []);
      }
      parametersByName.get(param.name)!.push(info);
    }

    const marks = new MarkedValues('readOnly', this.schemaConversion.maxNodes);

    // Process request body
    // A content map with no media type is no body
    const contentType = isSpecObject(requestBody?.content) ? selectRequestMediaType(describedMediaTypes(requestBody.content)) : undefined;
    if (contentType !== undefined) {
      // 3.2 also allows a Reference Object here; like the rest of generation, read it as resolved
      const mediaType = (requestBody!.content[contentType] ?? {}) as MediaTypeObject;

      // A media type with only `itemSchema` (a streamed body) is not read; the
      // generator records UNSUPPORTED_STREAMING_REQUEST_BODY for it. A boolean
      // schema is read: `true` is any body, `false` none
      const schema = requestBodySchema(contentType, mediaType);
      if (schema !== undefined) {
        const mediaExamples = this.includeExamples
          ? collectExampleValues(mediaType.example, mediaType.examples)
          : undefined;
        this.extractBodyParameters(
          schema,
          marks,
          parametersByName,
          /* c8 ignore next -- both sides of ?? tested: true by required body tests, false by optional body tests */
          requestBody!.required ?? false,
          contentType,
          textOf(requestBody!.description),
          mediaExamples,
          mediaType.encoding,
          ignored,
        );
      }
    }

    // Resolve conflicts and build schema + mapper
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    const mapper: ParameterMapper[] = [];
    const withBodyExamples: string[] = [];

    // A name used once keeps it; one used in several locations is renamed, never onto another input's key
    const taken = new Set([...parametersByName].filter(([, params]) => params.length === 1).map(([name]) => name));
    for (const [originalName, params] of parametersByName.entries()) {
      params.forEach((param, index) => {
        const inputKey =
          params.length === 1
            ? originalName
            : uniqueKey(this.namingStrategy.conflictResolver(originalName, param.location, index), taken);

        setOwnProperty(properties, inputKey, this.buildParameterSchema(param));
        if (param.required) {
          required.push(inputKey);
        }
        if (param.bodyExamples) withBodyExamples.push(inputKey);

        mapper.push(mapperEntry(inputKey, originalName, param));
      });
    }

    for (const { entry, schema } of credentials) {
      const inputKey = uniqueKey(entry.inputKey, taken);
      mapper.push({ ...entry, inputKey });
      if (schema) {
        setOwnProperty(properties, inputKey, schema);
        if (entry.required) required.push(inputKey);
      }
    }

    const inputSchema: JsonSchema = {
      type: 'object',
      properties,
      ...(required.length > 0 && { required }),
      additionalProperties: false,
    };
    if (withBodyExamples.length > 0) inputsWithBodyExamples.set(inputSchema, withBodyExamples);
    if (marks.lost) recordLostExamples(inputSchema);

    return { inputSchema, mapper, ignored };
  }

  /**
   * What one Parameter Object contributes: read from `schema` (with its
   * `style`, `explode`, `allowReserved`), or from `content` when it has no
   * `schema` or is in the query string, as a whole
   */
  private parameterInfo(param: ParameterObject): ParameterInfo {
    const wholeQuery = param.in === 'querystring';
    // `schema` wins when a parameter (wrongly) has both, as it always has; a
    // querystring parameter is defined by its content alone
    const content =
      wholeQuery || param.schema === undefined || param.schema === null
        ? readParameterContent(param)
        : ({ kind: 'absent' } as const);

    if (content.kind !== 'media') {
      return {
        name: param.name,
        location: param.in as ParameterLocation,
        required: isRequired(param),
        schema: parameterSchema(param.schema, content.kind),
        description: textOf(param.description),
        style: unlessContainer(param.style),
        explode: unlessContainer(param.explode),
        allowReserved: unlessContainer(param.allowReserved),
        deprecated: param.deprecated === true || undefined,
        examples: this.includeExamples ? collectExampleValues(param.example, param.examples) : undefined,
      };
    }

    // Serialized in a media type: style, explode and allowReserved do not apply
    const { mediaType: contentType, media } = content;
    const mediaSchema = ownProperty(media, 'schema');
    const encoding = ownProperty(media, 'encoding');
    return {
      name: param.name,
      // The whole query string is a query entry (ParameterLocation is unchanged)
      location: wholeQuery ? 'query' : (param.in as ParameterLocation),
      required: isRequired(param),
      // No schema (or no Media Type Object): unconstrained for JSON, an object for a form, else a string
      schema: (mediaSchema ?? schemaWithoutMediaSchema(contentType)) as SchemaOrBoolean,
      description: textOf(param.description),
      deprecated: param.deprecated === true || undefined,
      // The parameter's own example(s) first, else the media type's
      examples: this.includeExamples
        ? (collectExampleValues(param.example, param.examples) ??
          collectExampleValues(ownProperty(media, 'example'), ownProperty(media, 'examples') as Record<string, unknown>))
        : undefined,
      contentType,
      ...(wholeQuery && { wholeQuery: true }),
      serialization: {
        contentType,
        ...(isSpecObject(encoding) && Object.keys(encoding).length > 0 && { encoding }),
      },
    };
  }

  /**
   * Extract parameters from request body schema. `description` is the Request
   * Body Object's own: it goes on the one `body` input. A body whose
   * properties become inputs has no input it describes; the generator writes
   * it into the tool's description (`descriptionStrategy: 'full'`).
   * Its examples are shown without what `marks` leaves out. A name the body
   * requires and no property describes is an input that accepts any value,
   * or goes to `ignored` when the body allows no such property.
   */
  private extractBodyParameters(
    schema: SchemaOrBoolean | ReferenceObject,
    marks: MarkedValues,
    parametersByName: Map<string, ParameterInfo[]>,
    required: boolean,
    contentType: string,
    description: string | undefined,
    mediaExamples: unknown[] | undefined,
    encoding: Record<string, any> | undefined,
    ignored: IgnoredParameter[],
    prefix = '',
  ): void {
    // A boolean schema is a whole body: `true` any value (`{}`), `false` none
    // (`{ not: {} }`, so a required one cannot be satisfied, as the document says)
    if (typeof schema !== 'boolean' && (!schema || typeof schema !== 'object')) return;

    // Convert to JsonSchema for processing
    const jsonSchema = toJsonSchema(schema, this.schemaConversion);

    // Flatten object bodies into named parameters — including `allOf`
    // compositions, whose object members merge into one property set.
    const flattened = flattenObjectBody(jsonSchema);

    if (flattened) {
      const requiredFields = flattened.required;
      // JSON Schema lets `required` name a property nothing describes: a request has to have it, with any value
      const anyValue = required && isForm(contentType) ? ANY_FORM_VALUE : {};
      for (const name of requiredFields) {
        if (Object.hasOwn(flattened.properties, name)) continue;
        if (flattened.noOthers === undefined) setOwnProperty(flattened.properties, name, { ...anyValue });
        else ignored.push({ name, in: 'body', reason: `the body requires it, but ${flattened.noOthers}` });
      }
      // A required body with no required property to send is marked, so it is sent though the input gives none
      const requiredBody =
        required &&
        !Object.entries(flattened.properties).some(([name, property]) => requiredFields.has(name) && !isReadOnly(property));
      // An example of the whole body is split over the inputs its properties
      // become: { example: { name: 'Ada' } } -> name: ['Ada']
      const mediaParts = examplesByProperty([mediaExamples ?? []], schema, marks);
      const schemaParts = examplesByProperty(isLargeExample(flattened.examples) ? [] : flattened.examples, schema, marks);

      for (const [propName, propSchema] of Object.entries(flattened.properties)) {
        /* c8 ignore next -- prefix is only used internally and defaults to '' */
        const fullName = prefix ? `${prefix}.${propName}` : propName;
        const isRequired = required && requiredFields.has(propName);

        // Always an object: conversion turns every subschema into one (a
        // boolean `false` property into `{ not: {} }`, which keeps it as an
        // input that accepts no value)
        if (typeof propSchema === 'object' && !isReadOnly(propSchema)) {
          const propEncoding = ownProperty(encoding, propName) as Record<string, unknown> | undefined;
          // The property's own examples say more about it than those of the body's schema
          const own = propSchema.examples;
          const hasOwnExamples = Array.isArray(own) && own.length > 0;
          const mediaPart = mediaParts.get(propName);
          const schemaPart = mediaPart || hasOwnExamples ? undefined : schemaParts.get(propName);
          const info: ParameterInfo = {
            name: fullName,
            location: 'body',
            required: isRequired,
            schema: propSchema as JsonSchema,
            description: (propSchema as any).description,
            examples: mediaPart ?? schemaPart,
            bodyExamples: schemaPart !== undefined,
            serialization: {
              contentType,
              ...(propEncoding && { encoding: { [propName]: propEncoding } }),
              ...(isBinarySchema(propSchema as JsonSchema) && { binary: true }),
              ...(requiredBody && { requiredBody: true }),
            },
          };

          if (!parametersByName.has(fullName)) {
            parametersByName.set(fullName, []);
          }
          parametersByName.get(fullName)!.push(info);
        }
      }
    } else {
      // A request without this body says all that one with it can say
      if (!required && acceptsNoProperty(schema)) return;
      // Whole-body parameter: non-object bodies (arrays, primitives, binary)
      // and root oneOf/anyOf unions that cannot be flattened into properties.
      const bodyParamName = prefix || 'body';
      const examples = marks.omit(
        mediaExamples ?? (Array.isArray(jsonSchema.examples) ? jsonSchema.examples : []),
        schema,
      );
      const info: ParameterInfo = {
        name: bodyParamName,
        location: 'body',
        required,
        // When the steps ran out, its own examples could show a readOnly property
        schema: examples ? jsonSchema : withoutExamples(jsonSchema),
        // As for a parameter, it replaces the description of the schema, which is often shared by many operations
        description,
        examples,
        bodyExamples: mediaExamples === undefined && examples !== undefined && examples.length > 0,
        wholeBody: true,
        serialization: {
          contentType,
          ...(encoding && Object.keys(encoding).length > 0 && { encoding }),
          ...(isBinarySchema(jsonSchema) && { binary: true }),
        },
      };

      if (!parametersByName.has(bodyParamName)) {
        parametersByName.set(bodyParamName, []);
      }
      parametersByName.get(bodyParamName)!.push(info);
    }
  }

  /**
   * Build JSON Schema for a parameter
   */
  private buildParameterSchema(param: ParameterInfo): JsonSchema {
    const schema: JsonSchema = toJsonSchema(param.schema as any, this.schemaConversion);
    // The library's own annotations say where the value goes: one the document wrote would contradict the mapper
    for (const key of RESERVED_PARAMETER_ANNOTATIONS) delete (schema as Record<string, unknown>)[key];

    if (param.description) {
      schema.description = param.description;
    }

    // Parameter/media-type-level example(s) are more specific than schema-level
    // ones (OpenAPI: "the example SHOULD override the example provided by the
    // schema"), so they replace any schema-derived `examples`.
    if (param.examples && param.examples.length > 0) {
      schema.examples = param.examples as JsonSchema['examples'];
    }

    if (param.deprecated) {
      schema['deprecated'] = true;
    }

    // Add parameter metadata. `x-parameter-location` is the mapper type
    // (`query` for a whole-query parameter)
    (schema as any)['x-parameter-location'] = param.location;
    // The name of the API's header: a conflict rename only changes the input key
    if (param.location === 'header' && canDeclareMcpHeader(param.name, schema)) {
      schema[MCP_HEADER_KEYWORD] = param.name;
    }
    if (param.style) {
      (schema as any)['x-parameter-style'] = param.style;
    }
    if (param.explode !== undefined) {
      (schema as any)['x-parameter-explode'] = param.explode;
    }
    // A parameter defined with `content`: the media type its value is
    // serialized in (and, for `in: querystring`, that the value is the whole
    // query string)
    if (param.contentType !== undefined) {
      (schema as any)['x-parameter-content-type'] = param.contentType;
    }
    if (param.wholeQuery) {
      (schema as any)['x-parameter-whole-query'] = true;
    }

    return schema;
  }

  /** The mapper entry of each scheme the requirements name, with its input schema when the scheme is an input */
  private securityEntries(
    securityRequirements: SecurityRequirement[],
    includeInInput: boolean | string[],
    alternatives: SecurityRequirement[][],
  ): Array<{ entry: ParameterMapper; schema?: JsonSchema }> {
    const entries: Array<{ entry: ParameterMapper; schema?: JsonSchema }> = [];
    const seen = new Set<string>();
    // A choice of requirement objects: no scheme is required on its own
    const choice = alternatives.length > 1;
    const optional = alternatives.some((alternative) => alternative.length === 0);
    // The alternatives that name each scheme, with the scopes the first requirement of each asks for: read once, as a
    // document can have thousands of alternatives and schemes
    const namings = new Map<string, Array<{ index: number; scopes: string[] }>>();
    const certificateSchemes = new Set<string>();
    alternatives.forEach((alternative, index) => {
      for (const { scheme, type, scopes } of alternative) {
        if (type === 'mutualTLS') certificateSchemes.add(scheme);
        const naming = namings.get(scheme) ?? [];
        if (naming.length === 0) namings.set(scheme, naming);
        else if (naming[naming.length - 1].index === index) continue;
        naming.push({ index, scopes: scopes ?? [] });
      }
    });
    const clientCertificates = [...namings]
      .filter(([scheme]) => certificateSchemes.has(scheme))
      .map(([scheme, naming]) => ({ scheme, alternatives: naming.map(({ index }) => index) }));
    for (const secReq of securityRequirements) {
      const { scheme, type, name: apiKeyName, in: apiKeyIn, scopes } = secReq;
      // A scheme named in several alternative requirements is one credential
      if (seen.has(scheme)) continue;
      seen.add(scheme);

      const naming = namings.get(scheme) ?? [];
      const scopesDiffer = new Set(naming.map((named) => JSON.stringify(named.scopes))).size > 1;
      const securityInfo: SecurityParameterInfo = {
        scheme,
        type,
        scopes,
        ...(choice && {
          alternatives: naming.map((named) => named.index),
          ...(scopesDiffer && { alternativeScopes: naming.map((named) => named.scopes) }),
          ...(clientCertificates.length > 0 && { clientCertificates }),
          ...(optional && { optional }),
        }),
      };

      // Determine parameter details based on security type
      let inputKey: string;
      let headerKey: string;
      let paramLocation: ParameterLocation;
      let description: string;
      let schema: JsonSchema;

      if (type === 'http') {
        // HTTP auth (bearer, basic, etc.)
        inputKey = scheme;
        headerKey = 'Authorization';
        paramLocation = 'header';

        const httpScheme = 'httpScheme' in secReq && secReq.httpScheme ? secReq.httpScheme : 'bearer';
        const bearerFormat = 'bearerFormat' in secReq ? secReq.bearerFormat : undefined;

        securityInfo.httpScheme = httpScheme;
        if (bearerFormat) {
          securityInfo.bearerFormat = bearerFormat;
        }

        description = `${httpScheme.charAt(0).toUpperCase()}${httpScheme.slice(1)} authentication token`;
        if (bearerFormat) {
          description += ` (${bearerFormat})`;
        }

        schema = {
          type: 'string',
          description,
        };
      } else if (type === 'apiKey') {
        // API Key auth
        inputKey = scheme;
        headerKey = apiKeyName || 'X-API-Key';
        paramLocation = (apiKeyIn || 'header') as ParameterLocation;

        securityInfo.apiKeyName = apiKeyName;
        securityInfo.apiKeyIn = apiKeyIn;

        description = `API key for ${scheme}`;
        schema = {
          type: 'string',
          description,
        };
      } else if (type === 'oauth2' || type === 'openIdConnect') {
        // OAuth2 / OpenID Connect
        inputKey = scheme;
        headerKey = 'Authorization';
        paramLocation = 'header';

        description = `OAuth2 access token${scopes && scopes.length > 0 ? ` (scopes: ${scopes.join(', ')})` : ''}`;
        schema = {
          type: 'string',
          description,
        };
      } else {
        // mutualTLS: the HTTP client presents the certificate, there is nothing to map
        continue;
      }

      // In the input schema: every scheme when `true`, the listed ones when an array; always in the mapper
      const schemeInInput = includeInInput === true || (Array.isArray(includeInInput) && includeInInput.includes(scheme));
      // Without `x-mcp-header`: a header shows the credential to every proxy between the client and the server
      entries.push({
        entry: { inputKey, type: paramLocation, key: headerKey, required: !choice, security: securityInfo },
        ...(schemeInInput && { schema }),
      });
    }
    return entries;
  }
}

/** A parameter `resolve` leaves out of the tool */
export interface IgnoredParameter {
  /** The parameter's `name` */
  name: string;
  /** The parameter's `in` */
  in: string;
  /** Why it is not an input */
  reason: string;
}

/**
 * Header parameters a tool never takes: those OpenAPI says to ignore (`Accept`, `Content-Type`, `Authorization`)
 * and those that frame, route or forward a request, which the HTTP client, a credential or a proxy sets
 */
const IGNORED_HEADER_PARAMETERS: ReadonlySet<string> = new Set([
  'accept',
  'content-type',
  'authorization',
  'cookie',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'proxy-authorization',
  'proxy-authenticate',
  'proxy-connection',
  'forwarded',
  'x-original-url',
  'x-rewrite-url',
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
]);

function isIgnoredHeaderParameter(name: string): boolean {
  const lowerCaseName = name.toLowerCase();
  return IGNORED_HEADER_PARAMETERS.has(lowerCaseName) || lowerCaseName.startsWith('x-forwarded-');
}

/** The annotations `buildParameterSchema` writes, never taken from the document */
const RESERVED_PARAMETER_ANNOTATIONS = [
  MCP_HEADER_KEYWORD,
  'x-parameter-style',
  'x-parameter-explode',
  'x-parameter-content-type',
  'x-parameter-whole-query',
] as const;

/** A path parameter is always required (a path has no place without it); another only when `required: true` */
function isRequired(param: ParameterObject): boolean {
  return param.in === 'path' || param.required === true;
}

/**
 * The schema of a parameter that is not read from `content`. `null`, alone, is
 * an empty schema (`schema:` in YAML), which accepts any value; nothing, and
 * anything else that is no schema, is read as text.
 */
function parameterSchema(schema: unknown, content: ParameterContent['kind']): SchemaOrBoolean {
  if (typeof schema === 'boolean' || isSpecObject(schema)) return schema;
  return schema === null && content === 'absent' ? {} : { type: 'string' };
}

/**
 * `value` when it is a string, else nothing: the one reading of a field the
 * specification says is text (`summary`, `description`). YAML makes a number
 * of `2024` and `null` of an empty line, and neither is a title or a
 * description. Internal.
 */
export function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * `value`, a field that says how a parameter is written, unless it is a map or a list. Those say nothing of that, and
 * every tool would get a copy of what can be large (`INVALID_FIELD_TYPE`).
 */
function unlessContainer<T>(value: T): T | undefined {
  return value !== null && typeof value === 'object' ? undefined : value;
}

/** Where a value goes on the wire; header names compare in any case */
function wireName(location: string, name: string): string {
  return `${location}:${location === 'header' ? name.toLowerCase() : name}`;
}

/** `base`, or `base` with the first number from 2 that makes it a key not in `taken`; the key is then taken */
function uniqueKey(base: string, taken: Set<string>): string {
  let key = base;
  for (let suffix = 2; taken.has(key); suffix++) key = `${base}${suffix}`;
  taken.add(key);
  return key;
}

/**
 * Internal parameter info structure
 */
interface ParameterInfo {
  name: string;
  location: ParameterLocation;
  required: boolean;
  schema: SchemaOrBoolean | ReferenceObject | JsonSchema;
  description?: string;
  style?: string;
  explode?: boolean;
  allowReserved?: boolean;
  deprecated?: boolean;
  examples?: unknown[];
  /** `examples` are those of the body's schema */
  bodyExamples?: boolean;
  wholeBody?: boolean;
  /** The value is the whole query string (OpenAPI 3.2 `in: querystring`) */
  wholeQuery?: boolean;
  /** The media type of a parameter defined with `content`, whose value is serialized in it */
  contentType?: string;
  serialization?: {
    contentType?: string;
    encoding?: Record<string, any>;
    binary?: boolean;
  };
}

/**
 * The mapper entry of one input property. A parameter defined with `content`
 * gets no `style`, `explode` or `allowReserved`: OpenAPI says they do not
 * apply to it.
 */
function mapperEntry(inputKey: string, originalName: string, param: ParameterInfo): ParameterMapper {
  const entry: ParameterMapper = { inputKey, type: param.location, key: originalName, required: param.required };
  if (param.contentType === undefined) {
    entry.style = param.style;
    entry.explode = param.explode;
    entry.allowReserved = param.allowReserved;
  }
  entry.serialization = param.serialization;
  if (param.wholeBody) entry.wholeBody = true;
  if (param.wholeQuery) entry.wholeQuery = true;
  return entry;
}

/** Keywords that describe a value without constraining it: of several definitions, the last one's is kept */
const ANNOTATION_KEYWORDS: ReadonlySet<string> = new Set([
  'description',
  'title',
  'examples',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  '$comment',
]);

/** Keywords read together with their sibling keywords: joined with another definition's, they would read its too */
const SIBLING_READ_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'then',
  'else',
  'contains',
  'minContains',
  'maxContains',
  'items',
  'prefixItems',
  'properties',
  'additionalProperties',
  'patternProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
]);

const isAnnotationKeyword = (keyword: string): boolean => ANNOTATION_KEYWORDS.has(keyword) || keyword.startsWith('x-');

/**
 * The definitions of one property, in the order `allOf` members assign them,
 * as one schema: each keyword of every definition, an annotation taken from
 * the last that has it. When two set a constraint keyword differently, or
 * several constrain and one holds a `SIBLING_READ_KEYWORDS` keyword, the
 * `allOf` of all of them, which JSON Schema reads as every one applying, with
 * the annotations beside it (a `readOnly` is read there). A keyword left out
 * over a mistake counts as it was written (`withLost`): `type: String` in one
 * of them makes no upload of the other. The definitions are `toJsonSchema`
 * results, so objects (a boolean one included).
 */
function mergeDefinitions(definitions: unknown[]): unknown {
  if (definitions.length === 1) return definitions[0];
  const converted = definitions as Record<string, unknown>[];
  // `$ref`s to one schema define it once, whatever texts stand beside them
  const distinct = [...new Map(converted.map((definition) => [conversionOf(definition), definition])).values()];
  const joined = isOneSchema(distinct.map(withLost));
  const kept = ([keyword]: [string, unknown]): boolean => joined || isAnnotationKeyword(keyword);
  const merged: Record<string, unknown> = joined ? {} : { allOf: distinct };
  for (const [keyword, value] of joinKeywords(converted).filter(kept)) setOwnProperty(merged, keyword, value);
  const lost = joinKeywords(converted.map(withLost)).filter((entry) => kept(entry) && merged[entry[0]] !== entry[1]);
  rememberLost(merged, Object.fromEntries(lost));
  return merged;
}

/** Whether the keywords of all `definitions` in one schema say the same as every one applying */
function isOneSchema(definitions: Record<string, unknown>[]): boolean {
  const constraints = definitions
    .map((definition) => Object.entries(definition).filter(([keyword]) => !isAnnotationKeyword(keyword)))
    .filter((entries) => entries.length > 0);
  if (constraints.length > 1 && constraints.flat().some(([keyword]) => SIBLING_READ_KEYWORDS.has(keyword))) return false;
  const values = new Map(constraints.flat());
  return constraints.flat().every(([keyword, value]) => values.get(keyword) === value);
}

/** Each keyword of every one of `definitions`, with the value of the last that has it */
const joinKeywords = (definitions: Record<string, unknown>[]): [string, unknown][] => [
  ...new Map(definitions.flatMap((definition) => Object.entries(definition))),
];

/** Any value a field of a form can say: it has no `null` and no empty list */
const ANY_FORM_VALUE: JsonSchema = { type: ['string', 'number', 'boolean', 'object', 'array'], minItems: 1 };

function isForm(mediaType: string): boolean {
  const kind = classifyBodyMediaType(mediaType);
  return kind === 'form' || kind === 'multipart';
}

/** Keywords that, unless `false`, let a body (or `allOf` member) hold properties it does not name */
const OPENING_KEYWORDS = ['additionalProperties', 'unevaluatedProperties'] as const;

/**
 * Keywords of an object body named properties cannot say: a body (or `allOf`
 * member) holding one is kept whole, so the tool keeps the constraint
 */
const WHOLE_BODY_KEYWORDS = [
  'oneOf',
  'anyOf',
  'not',
  'if',
  'minProperties',
  'maxProperties',
  'dependentRequired',
  'dependentSchemas',
  'patternProperties',
  'propertyNames',
  'enum',
  'const',
] as const;

/**
 * A flattened view of an object request body: the combined property map and
 * required set, with `allOf` members merged in (a property several members
 * define is the `allOf` of their definitions, required sets union).
 */
interface FlattenedObjectBody {
  properties: Record<string, JsonSchema>;
  /** Can name a property that is not in `properties` */
  required: Set<string>;
  /** Why a name of `required` that is not in `properties` is no input; `undefined` when it is one */
  noOthers?: string;
  /**
   * The `examples` lists of the schema and its `allOf` members, each value
   * one of the whole body, in the order an annotation is taken from them
   * (`mergeDefinitions`): the schema's, then the last member's first
   */
  examples: unknown[][];
}

/**
 * The inputs of a `resolve` result that show the examples of the body's
 * schema. Kept beside the result, as its type is public.
 */
const inputsWithBodyExamples = new WeakMap<object, string[]>();

/**
 * `schema`, what later steps made of the input schema `resolved`, without the
 * examples of the body's schema; `undefined` when it shows none. Nobody asked
 * for them, so they are the first to go when a schema is too large: they must
 * not cost the tool its depth, or the tool itself.
 */
export function withoutBodyExamples(resolved: JsonSchema, schema: JsonSchema): JsonSchema | undefined {
  const inputs = inputsWithBodyExamples.get(resolved);
  if (!inputs) return undefined;
  const properties = { ...schema.properties };
  for (const input of inputs) setOwnProperty(properties, input, withoutExamples(properties[input] as JsonSchema));
  return { ...schema, properties };
}

/**
 * The most values the examples of a body's schema may hold together to be
 * split over the inputs: nobody asked for them, and a client reads each value
 * of a tool, so a larger one would cost more than it explains.
 */
const MAX_SPLIT_EXAMPLE_VALUES = 1_000;

/** Whether `examples` hold more than `MAX_SPLIT_EXAMPLE_VALUES` values (one that contains itself does); counts no further */
function isLargeExample(examples: unknown[]): boolean {
  const pending = [...examples];
  for (let counted = 0; pending.length > 0; counted++) {
    if (counted + pending.length > MAX_SPLIT_EXAMPLE_VALUES) return true;
    const value = pending.pop();
    if (value === null || typeof value !== 'object') continue;
    const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
    if (children.length > MAX_SPLIT_EXAMPLE_VALUES) return true;
    pending.push(...children);
  }
  return false;
}

/** `schema` without its own `examples` */
function withoutExamples(schema: JsonSchema): JsonSchema {
  const { examples: _examples, ...rest } = schema;
  return rest;
}

/**
 * What the examples of a whole body say of each property: its values in the
 * first of `lists` that has any. An example that is not an object has none.
 *
 * They are read against `schema`, the body's as the document has it: what is
 * `readOnly` in it is left out also where the converted schema ends
 * (`maxDepth`), as a value can go deeper.
 */
function examplesByProperty(lists: unknown[][], schema: unknown, marks: MarkedValues): Map<string, unknown[]> {
  const byProperty = new Map<string, unknown[]>();
  const sendable = marks.omit(lists.flat(), schema) ?? [];
  let start = 0;
  for (const { length } of lists) {
    const parts = new Map<string, unknown[]>();
    for (const example of sendable.slice(start, (start += length))) {
      if (!isSpecObject(example)) continue;
      for (const [name, value] of Object.entries(example)) {
        if (value === undefined || byProperty.has(name)) continue;
        const values = parts.get(name);
        if (values) values.push(value);
        else parts.set(name, [value]);
      }
    }
    for (const [name, values] of parts) byProperty.set(name, values);
  }
  return byProperty;
}

/**
 * Collect the property map, required set and examples of an object schema, merging
 * `allOf` members (in order). Returns 'whole' when the schema — or ANY allOf
 * member, at any depth — carries a keyword named properties cannot say
 * (`WHOLE_BODY_KEYWORDS`: a `oneOf`/`anyOf` union, `not`, `if`, a property
 * count, ...): flattening would delete that constraint, so the caller must
 * keep the body whole.
 *
 * A key sits where it first appears in the sequence of assignments a
 * recursive `Object.assign` of each member's merged map, in order, followed
 * by the schema's own `properties`, would make; its value merges every
 * definition, in that order (`mergeDefinitions`), since JSON Schema applies
 * every member, where an assignment would keep only the last. Building that map for every member would
 * cost quadratic time and memory on a long `allOf` chain (each level copies
 * the whole map below it), so the two are found directly instead, by walks
 * that each visit a member once — every key of a repeated member has already
 * appeared (forward) or been assigned for the last time (backward). Both
 * walks keep their own stacks, so any `allOf` chain can be flattened (issue
 * #50). The schema is a `toJsonSchema` result, which is acyclic.
 */
function collectObjectMembers(schema: JsonSchema): FlattenedObjectBody | 'whole' {
  // Forward, in assignment order (a member's members, then its own
  // properties): each key's first appearance, every required field, and
  // whether a union is reachable
  const keys: string[] = [];
  const seenKeys = new Set<string>();
  const required = new Set<string>();
  const entered = new Set<object>();
  let noOthers: string | undefined;
  const frames: { schema: Record<string, unknown>; members: unknown[]; next: number }[] = [];
  // False when `member` holds a constraint named properties cannot say
  const enter = (member: unknown): boolean => {
    /* c8 ignore next -- defensive: toJsonSchema always yields objects, so non-object members cannot reach here */
    if (!member || typeof member !== 'object') return true;
    if (entered.has(member)) return true;
    entered.add(member);
    const record = member as Record<string, unknown>;
    // A keyword left out over a mistake in it still says that the body can hold other properties
    const written = withLost(member);
    if (WHOLE_BODY_KEYWORDS.some((keyword) => written[keyword] !== undefined)) return false;
    // Other properties the body accepts could not be sent through a closed input
    if (OPENING_KEYWORDS.some((keyword) => written[keyword] !== undefined && written[keyword] !== false)) return false;
    if (OPENING_KEYWORDS.some((keyword) => written[keyword] === false)) {
      noOthers = 'describes no such property and allows no other';
    } else if (isReferenceObject(member)) {
      noOthers ??= 'a reference in its schema that was not read may describe it';
    }
    frames.push({ schema: record, members: Array.isArray(record['allOf']) ? record['allOf'] : [], next: 0 });
    return true;
  };
  if (!enter(schema)) return 'whole';
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    if (frame.next < frame.members.length) {
      if (!enter(frame.members[frame.next++])) return 'whole';
      continue;
    }
    frames.pop();
    const own = frame.schema;
    if (own['properties'] && typeof own['properties'] === 'object') {
      for (const key of Object.keys(own['properties'])) {
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          keys.push(key);
        }
      }
    }
    if (Array.isArray(own['required'])) {
      own['required'].forEach((field: string) => required.add(field));
    }
  }

  // Backward — own properties, then members from last to first: each key's
  // definitions, last assigned first, and the examples of the whole body
  const values = new Map<string, unknown[]>();
  const examples: unknown[][] = [];
  const assigned = new Set<object>();
  const pending: unknown[] = [schema];
  while (pending.length > 0) {
    const member = pending.pop();
    if (!member || typeof member !== 'object' || assigned.has(member)) continue;
    assigned.add(member);
    const record = member as Record<string, unknown>;
    if (record['properties'] && typeof record['properties'] === 'object') {
      const own = record['properties'] as Record<string, unknown>;
      for (const key of Object.keys(own)) {
        const definitions = values.get(key) ?? [];
        if (!definitions.includes(own[key])) definitions.push(own[key]);
        values.set(key, definitions);
      }
    }
    if (Array.isArray(record['examples'])) examples.push(record['examples']);
    // Pushed in order, so the last member is assigned first
    if (Array.isArray(record['allOf'])) {
      for (const child of record['allOf'] as unknown[]) pending.push(child);
    }
  }

  const properties: Record<string, JsonSchema> = {};
  for (const key of keys) setOwnProperty(properties, key, mergeDefinitions(values.get(key)!.reverse()));
  return { properties, required, noOthers, examples };
}

/**
 * Flatten an object body schema — including `allOf` compositions — into a
 * single property map. Returns undefined when the body cannot be represented
 * as named properties: a `WHOLE_BODY_KEYWORDS` constraint or an open
 * `OPENING_KEYWORDS` keyword at the root OR inside any allOf member
 * (flattening would delete it), non-object schemas
 * (arrays, primitives, binary), and objects without a property a request
 * sends (free-form, or every property `readOnly`).
 */
function flattenObjectBody(schema: JsonSchema): FlattenedObjectBody | undefined {
  const collected = collectObjectMembers(schema);
  if (collected === 'whole') return undefined;
  return Object.values(collected.properties).some((property) => !isReadOnly(property)) ? collected : undefined;
}

/** Keywords that say something about a closed object or make it refuse more: with them it accepts no property either */
const CLOSED_OBJECT_KEYWORDS: ReadonlySet<string> = new Set([
  ...ANNOTATION_KEYWORDS,
  // They name the schema, or schemas that only a reference uses
  '$schema',
  '$id',
  '$anchor',
  '$defs',
  'definitions',
  'example',
  'externalDocs',
  'xml',
  'required',
  'minProperties',
  'maxProperties',
  'dependentRequired',
  'propertyNames',
  'enum',
  'const',
  'not',
]);

/**
 * Whether `{}` is certainly all that a body accepts: an object that is closed
 * (an `OPENING_KEYWORDS` keyword is `false`) and names no property a request
 * sends, over the schema and its `allOf` members.
 *
 * The body is then no input, so a wrong yes takes a value away from the
 * caller, and a wrong no only leaves an input nobody needs. Any keyword that
 * is not known to be harmless therefore makes it a no: one that can hold or
 * evaluate a property (`$ref`, `anyOf`, `if`, `patternProperties`, ...), and
 * `additionalProperties` with a schema beside `unevaluatedProperties: false`,
 * which allows what the first describes. So does a type that is not said to be
 * only `object`, and `x-nullable: true`, which is read as `nullable` in every
 * version: the body can be `null`. `schema` is the document's: a converted one
 * can have lost a keyword below its last level. A text beside a `$ref` says
 * nothing of what is accepted.
 */
function acceptsNoProperty(schema: unknown): boolean {
  let closed = false;
  let onlyObject = false;
  const names = new Set<string>();
  const readOnly = new Set<string>();
  // A set grows while it is read, and holds a repeated member once
  const members = new Set<unknown>([undescribed(schema)]);
  for (const member of members) {
    if (!isSpecObject(member)) return false;
    for (const [keyword, value] of Object.entries(member)) {
      if (keyword === 'type') {
        onlyObject ||= value === 'object' || (Array.isArray(value) && value.length === 1 && value[0] === 'object');
      } else if (keyword === 'additionalProperties' || keyword === 'unevaluatedProperties') {
        if (value !== false) return false;
        closed = true;
      } else if (keyword === 'allOf' && Array.isArray(value)) {
        for (const child of value) members.add(undescribed(child));
      } else if (keyword === 'properties' && isSpecObject(value)) {
        for (const [name, property] of Object.entries(value)) {
          // Two definitions that say different things leave it open whether it is sent
          if (isSpecObject(property) && property['readOnly'] === false) return false;
          names.add(name);
          if (isReadOnly(property)) readOnly.add(name);
        }
      } else if (
        keyword === 'x-nullable' ? value === true : !CLOSED_OBJECT_KEYWORDS.has(keyword) && !keyword.startsWith('x-')
      ) {
        return false;
      }
    }
  }
  return closed && onlyObject && names.size === readOnly.size;
}

/** A readOnly property is never sent in a request (OpenAPI Schema Object `readOnly`) */
function isReadOnly(schema: unknown): boolean {
  return isSpecObject(schema) && withLost(schema)['readOnly'] === true;
}

/**
 * Does the schema declare raw binary content (a file part / binary body)?
 * OpenAPI 3.0 uses `format: binary`; 3.1 omits `type` and uses
 * `contentMediaType` alone for raw binary — a schema with `type: 'string'`
 * and `contentMediaType` is an embedded *string* payload, not a file part.
 */
function isBinarySchema(schema: JsonSchema): boolean {
  /* c8 ignore next -- defensive: callers pass toJsonSchema results, which are always objects */
  if (!schema || typeof schema !== 'object') return false;
  // `type: Object`, left out over the mistake, is still no missing `type`
  const record = withLost(schema);
  if (record['format'] === 'binary') return true;
  return (
    typeof record['contentMediaType'] === 'string' &&
    record['contentEncoding'] === undefined &&
    record['type'] === undefined
  );
}

/**
 * Collect concrete example values from OpenAPI `example` / `examples` fields
 * (parameter or media-type level). The `examples` map wins over the singular
 * `example` (they are mutually exclusive per OpenAPI); `$ref` entries are
 * skipped because example refs are not dereferenced into values here.
 * Returns undefined when nothing usable is present.
 *
 * Of an Example Object, the data form is used: OpenAPI 3.2 `dataValue` when
 * present, else `value`. `serializedValue` and `externalValue` hold the
 * serialized form (or a link to it), not data, so an example with only those
 * is left out.
 *
 * Internal helper shared with ResponseBuilder (not part of the public barrel).
 */
export function collectExampleValues(
  example: unknown,
  examples?: Record<string, unknown> | unknown[],
): unknown[] | undefined {
  if (examples && !Array.isArray(examples)) {
    const values = Object.values(examples)
      .filter((entry) => entry !== null && typeof entry === 'object' && !isReferenceObject(entry))
      .map((entry) => {
        const dataValue = ownProperty(entry, 'dataValue');
        return dataValue !== undefined ? dataValue : (entry as { value?: unknown }).value;
      })
      .filter((value) => value !== undefined);
    if (values.length > 0) {
      return values;
    }
  }
  if (example !== undefined) {
    return [example];
  }
  return undefined;
}
