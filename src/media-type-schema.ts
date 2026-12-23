/**
 * The order in which the media types of a request are preferred, and one
 * reading of a Media Type Object that declares no schema, for request bodies
 * and responses. OpenAPI does not require one: "Content transferred in binary
 * (octet-stream) MAY omit `schema`", and `application/json: {}` is "arbitrary
 * JSON without constraints" (3.1.1 4.8.14.3, 3.2.0 4.14.7), in "either input
 * payloads ... or response payloads".
 *
 * @module
 */
import { ownProperty } from 'openapi-spec';
import type { SchemaOrBoolean } from './types';
import { isPresentSchema, isReferenceObject } from './types';
import { classifyBodyMediaType } from './media-type';

/**
 * Whether a Media Type Object leaves its content open: it has neither a
 * `schema` nor an `itemSchema` (whose content is a stream). An unresolved
 * reference does not count: it may have a schema.
 */
export function declaresNoSchema(media: unknown): boolean {
  if (isReferenceObject(media) || isPresentSchema(ownProperty(media, 'schema'))) return false;
  return (ownProperty(media, 'itemSchema') ?? undefined) === undefined;
}

/**
 * Request media types in order of preference: the one a request body is read
 * in, and the one a parameter's `content` is read in when it (wrongly) lists
 * several. Any other media type comes after these, in document order, but for
 * a JSON one, which comes before XML (see `selectRequestMediaType`).
 */
const REQUEST_MEDIA_TYPE_PREFERENCES: readonly string[] = Object.freeze([
  'application/json',
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'application/xml',
  'text/plain',
]);

/**
 * The first of `REQUEST_MEDIA_TYPE_PREFERENCES` present (with a value) in a
 * `content` map, else its first key; `undefined` for an empty map.
 */
export function preferredMediaType(content: Record<string, unknown>): string | undefined {
  return REQUEST_MEDIA_TYPE_PREFERENCES.find((preference) => ownProperty(content, preference)) ?? Object.keys(content)[0];
}

/**
 * The media types of a request body's `content` one is chosen from: those
 * with a schema, or all when none has one. So `application/json: {}` does not
 * hide an `application/xml` with a schema. An unresolved reference counts as
 * one with a schema, which it may have.
 */
export function describedMediaTypes(content: Record<string, unknown>): Record<string, unknown> {
  const described = Object.entries(content).filter(
    ([, media]) => isReferenceObject(media) || isPresentSchema(ownProperty(media, 'schema')),
  );
  return described.length > 0 ? Object.fromEntries(described) : content;
}

/**
 * The schema of a request body read in `mediaType`: the media type's own, or,
 * when it declares none, one for its class (`classifyBodyMediaType`): any
 * value for JSON, an object for a form, text for text and XML, bytes for the
 * rest. `undefined` when the body cannot be read: a media type with only
 * `itemSchema` (a streamed body), a reference that was not resolved, or a key
 * that names no media type.
 */
export function requestBodySchema(mediaType: string, media: unknown): SchemaOrBoolean | undefined {
  const schema = ownProperty(media, 'schema');
  if (isPresentSchema(schema)) return schema as SchemaOrBoolean;
  if (!declaresNoSchema(media)) return undefined;
  switch (classifyBodyMediaType(mediaType)) {
    case 'json':
      return {};
    case 'form':
    case 'multipart':
      return { type: 'object' };
    case 'text':
      return { type: 'string' };
    case 'binary':
      return { type: 'string', format: 'binary' };
    default:
      return undefined;
  }
}
