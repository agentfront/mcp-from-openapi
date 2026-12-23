/**
 * How a Media Type Object without a schema is read, for request bodies
 * (`ParameterResolver`) and responses (`ResponseBuilder`).
 */
import { declaresNoSchema } from '../media-type-schema';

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
