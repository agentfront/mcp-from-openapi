/**
 * How a Media Type Object without a schema is read, for request bodies
 * (`ParameterResolver`) and responses (`ResponseBuilder`).
 */
import { declaresNoSchema, describedMediaTypes, preferredMediaType, requestBodySchema } from '../media-type-schema';
import { selectRequestMediaType } from '../parameter-resolver';

describe('declaresNoSchema', () => {
  it.each([
    ['an empty Media Type Object', {}],
    ['only examples', { examples: { a: { value: 1 } } }],
    ['a schema and an itemSchema that are null', { schema: null, itemSchema: null }],
    ['no value (YAML `application/json:`)', null],
  ])('holds for %s', (_label, media) => {
    expect(declaresNoSchema(media)).toBe(true);
  });

  it.each([
    ['a schema', { schema: { type: 'string' } }],
    ['the empty schema, which is one', { schema: {} }],
    ['a boolean schema', { schema: false }],
    ['only itemSchema: a stream', { itemSchema: {} }],
    ['an unresolved reference, which may have a schema', { $ref: '#/components/mediaTypes/Pet' }],
  ])('does not hold for %s', (_label, media) => {
    expect(declaresNoSchema(media)).toBe(false);
  });
});

describe('preferredMediaType', () => {
  it('is the first of the preferred media types that has a value, else the first in the document', () => {
    expect(preferredMediaType({ 'text/plain': {}, 'application/xml': {}, 'multipart/form-data': null })).toBe('application/xml');
    expect(preferredMediaType({ 'application/hal+json': {}, 'application/xml': {} })).toBe('application/xml');
    expect(preferredMediaType({ 'text/csv': {}, 'application/hal+json': {} })).toBe('text/csv');
    expect(preferredMediaType({})).toBeUndefined();
  });
});

describe('describedMediaTypes', () => {
  const schema = { type: 'string' };
  // the media type a request body is read in
  const selected = (content: Record<string, unknown>) => selectRequestMediaType(describedMediaTypes(content));

  it('prefers a media type with a schema over one without, else keeps the order of the request media types', () => {
    expect(selected({ 'application/json': {}, 'application/xml': { schema } })).toBe('application/xml');
    expect(selected({ 'application/json': {}, 'text/csv': { schema }, 'text/plain': { schema } })).toBe('text/plain');
    expect(selected({ 'application/json': { itemSchema: schema }, 'text/csv': { schema: false } })).toBe('text/csv');
    expect(selected({ 'application/xml': { schema }, 'application/json': { schema } })).toBe('application/json');
    // none has a schema: the same order, then the first in the document
    expect(selected({ 'image/jpeg': {}, 'image/png': {} })).toBe('image/jpeg');
    expect(selected({ 'image/jpeg': {}, 'application/json': {} })).toBe('application/json');
    expect(selected({})).toBeUndefined();
    // a schema counts before JSON does
    expect(selected({ 'application/hal+json': {}, 'application/xml': { schema } })).toBe('application/xml');
    // a media type that was not resolved may have a schema
    expect(selected({ 'application/xml': { schema }, 'application/json': { $ref: '#/x' } })).toBe('application/json');
  });
});

describe('requestBodySchema', () => {
  it('is the schema of the media type when it has one, a boolean included', () => {
    for (const schema of [{ type: 'integer' }, {}, true, false]) {
      expect(requestBodySchema('image/png', { schema })).toBe(schema);
    }
    expect(requestBodySchema('application/json', { schema: { type: 'integer' }, itemSchema: {} })).toEqual({ type: 'integer' });
  });

  it.each([
    ['application/json', {}],
    ['application/x-www-form-urlencoded', { type: 'object' }],
    ['multipart/form-data', { type: 'object' }],
    ['application/xml', { type: 'string' }],
    ['image/png', { type: 'string', format: 'binary' }],
  ])('is one for the class of %s when there is none', (mediaType, schema) => {
    expect(requestBodySchema(mediaType, {})).toEqual(schema);
  });

  it('is undefined for a stream, an unresolved reference and a key that names no media type', () => {
    expect(requestBodySchema('application/jsonl', { itemSchema: {} })).toBeUndefined();
    expect(requestBodySchema('application/json', { $ref: '#/components/mediaTypes/Pet' })).toBeUndefined();
    expect(requestBodySchema('json', {})).toBeUndefined();
  });
});
