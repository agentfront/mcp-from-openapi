/**
 * One reading of a Media Type Object that declares no schema, for request
 * bodies and responses. OpenAPI does not require one: "Content transferred in
 * binary (octet-stream) MAY omit `schema`", and `application/json: {}` is
 * "arbitrary JSON without constraints" (3.1.1 4.8.14.3, 3.2.0 4.14.7), in
 * "either input payloads ... or response payloads".
 *
 * @module
 */
import { ownProperty } from 'openapi-spec';
import { isPresentSchema, isReferenceObject } from './types';

/**
 * Whether a Media Type Object leaves its content open: it has neither a
 * `schema` nor an `itemSchema` (whose content is a stream). An unresolved
 * reference does not count: it may have a schema.
 */
export function declaresNoSchema(media: unknown): boolean {
  if (isReferenceObject(media) || isPresentSchema(ownProperty(media, 'schema'))) return false;
  return (ownProperty(media, 'itemSchema') ?? undefined) === undefined;
}
