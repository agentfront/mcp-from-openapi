/**
 * How much the objects of a document its caller made may share (`assertBoundedParts`)
 */
import { ParseError } from '../errors';
import { assertBoundedParts } from '../shared-parts';

const many = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));
const schemas = (count: number, make: (index: number) => object) => ({
  components: { schemas: Object.fromEntries(many(count, (index) => [`S${index}`, make(index)])) },
});
const refused = (document: object) => {
  try {
    assertBoundedParts(document);
    return false;
  } catch (error) {
    expect(error).toBeInstanceOf(ParseError);
    expect((error as ParseError).message).toMatch(/^The objects of the document share more than 500000 values, /);
    expect((error as ParseError).context).toEqual({ maxRepeatedValues: 500_000 });
    return true;
  }
};

describe('assertBoundedParts', () => {
  const list = many(1_000, () => 1);

  it('counts a list for each object that holds it after the first, up to 2,000,000 entries', () => {
    expect(refused(schemas(2_001, () => ({ enum: list })))).toBe(false);
    expect(refused(schemas(2_002, () => ({ enum: list })))).toBe(true);
    // The same schema at any number of places holds it once
    const schema = { enum: list };
    expect(refused({ paths: many(10_000, () => ({ schema })), ...schemas(2_000, () => schema) })).toBe(false);
  });

  it('counts a map of schemas and one of lists, and no other object', () => {
    const map = Object.fromEntries(many(1_000, (index) => [String(index), {}]));
    for (const key of ['properties', '$defs', 'patternProperties', 'dependentRequired']) {
      expect(refused(schemas(2_500, () => ({ [key]: map })))).toBe(true);
    }
    for (const key of ['items', 'default', 'x-data']) expect(refused(schemas(2_500, () => ({ [key]: map })))).toBe(false);
  });

  it('counts a long text that validation reads through', () => {
    const text = 'a'.repeat(1_000_000);
    const held = (key: string, value: string, count: number) => refused(schemas(count, () => ({ [key]: value })));
    expect([held('operationId', text, 51), held('operationId', text, 52)]).toEqual([false, true]);
    expect([held('$ref', text, 51), held('$ref', text, 52)]).toEqual([false, true]);
    expect([held('pattern', text, 13), held('pattern', text, 14)]).toEqual([false, true]);
    // A key too, whatever it names
    const named = (count: number) => refused(schemas(count, () => ({ patternProperties: { [text]: {} } })));
    expect([named(51), named(52)]).toEqual([false, true]);
    expect(refused(schemas(52, () => ({ [text]: 'text' })))).toBe(true);
    // Not one that is not read, nor a short one
    expect(held('description', text, 100)).toBe(false);
    expect(held('name', 'a'.repeat(1_000), 60_000)).toBe(false);
  });

  it('reads an object that holds itself once', () => {
    const node: Record<string, unknown> = { enum: list };
    node['properties'] = { node };
    node['allOf'] = [node, null];
    expect(refused({ node })).toBe(false);
  });
});
