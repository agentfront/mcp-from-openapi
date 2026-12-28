/**
 * Tests for SchemaBuilder class
 */

import { SchemaError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { SchemaBuilder, TRUNCATION_NOTE } from '../schema-builder';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('SchemaBuilder', () => {
  describe('merge', () => {
    it('should return empty object for empty array', () => {
      const result = SchemaBuilder.merge([]);
      expect(result).toEqual({ type: 'object' });
    });

    it('should return single schema unchanged', () => {
      const schema = { type: 'object', properties: { id: { type: 'string' } } } as any;
      const result = SchemaBuilder.merge([schema]);
      expect(result).toEqual(schema);
    });

    it('should merge multiple schemas', () => {
      const schema1 = {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      } as any;
      const schema2 = {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      } as any;
      const result = SchemaBuilder.merge([schema1, schema2]);

      expect(result.properties).toHaveProperty('id');
      expect(result.properties).toHaveProperty('name');
      expect(result.required).toContain('id');
      expect(result.required).toContain('name');
    });

    it('should handle schemas without properties', () => {
      const schema1 = { type: 'object' } as any;
      const schema2 = { type: 'object', properties: { id: { type: 'string' } } } as any;
      const result = SchemaBuilder.merge([schema1, schema2]);

      expect(result.properties).toHaveProperty('id');
    });

    it('should handle schemas without required', () => {
      const schema1 = { type: 'object', properties: { id: { type: 'string' } } } as any;
      const schema2 = { type: 'object', properties: { name: { type: 'string' } } } as any;
      const result = SchemaBuilder.merge([schema1, schema2]);

      expect(result.properties).toHaveProperty('id');
      expect(result.properties).toHaveProperty('name');
      expect(result.required).toEqual([]);
    });
  });

  describe('union', () => {
    it('should return empty object for empty array', () => {
      const result = SchemaBuilder.union([]);
      expect(result).toEqual({});
    });

    it('should return single schema unchanged', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.union([schema]);
      expect(result).toEqual(schema);
    });

    it('should create oneOf for multiple schemas', () => {
      const schemas = [{ type: 'string' }, { type: 'number' }] as any;
      const result = SchemaBuilder.union(schemas);

      expect(result.oneOf).toEqual(schemas);
    });
  });

  describe('clone', () => {
    it('should create deep copy', () => {
      const schema = {
        type: 'object',
        properties: {
          nested: { type: 'object', properties: { value: { type: 'string' } } },
        },
      } as any;
      const cloned = SchemaBuilder.clone(schema);

      expect(cloned).toEqual(schema);
      expect(cloned).not.toBe(schema);
      expect(cloned.properties).not.toBe(schema.properties);
    });

    it('takes a schema that shares its parts, up to a limit', () => {
      const doubled = (levels: number) => {
        let schema: any = { type: 'string' };
        for (let level = 0; level < levels; level++) schema = { anyOf: [schema, schema] };
        return schema;
      };
      expect(SchemaBuilder.clone(doubled(5))).toEqual(doubled(5));
      expect(() => SchemaBuilder.clone(doubled(40))).toThrow(
        expect.objectContaining({
          name: 'SchemaError',
          message:
            'The schema cannot be copied: it repeats shared values (YAML aliases or shared objects) that expand to more than 500000 values when copied.',
          context: { maxRepeatedValues: 500_000 },
        }),
      );
    });
  });

  describe('removeRefs', () => {
    it('should remove $ref from schema', () => {
      const schema = {
        type: 'object',
        $ref: '#/components/schemas/User',
        properties: {
          nested: { $ref: '#/components/schemas/Address' },
        },
      } as any;
      const result = SchemaBuilder.removeRefs(schema);

      expect(result.$ref).toBeUndefined();
      expect((result as any).properties?.nested.$ref).toBeUndefined();
    });

    it('should handle null and primitive values', () => {
      const schema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          count: 42,
          nullable: null,
        },
      } as any;
      const result = SchemaBuilder.removeRefs(schema);

      expect(result.type).toBe('object');
      expect((result as any).properties?.count).toBe(42);
    });

    it('should handle arrays in schema', () => {
      const schema = {
        type: 'array',
        items: { $ref: '#/components/schemas/Item' },
      } as any;
      const result = SchemaBuilder.removeRefs(schema);

      expect((result as any).items.$ref).toBeUndefined();
    });

    it('should handle schema with primitive nested values', () => {
      const schema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
        maxItems: 5,
        title: 'test',
      } as any;
      const result = SchemaBuilder.removeRefs(schema);

      expect(result.type).toBe('object');
      expect((result as any).maxItems).toBe(5);
    });
  });

  describe('withDescription', () => {
    it('should add description to schema', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withDescription(schema, 'A test string');

      expect(result.description).toBe('A test string');
      expect(result.type).toBe('string');
    });
  });

  describe('withExample', () => {
    it('should add example to schema', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withExample(schema, 'example value');

      expect(result.examples).toEqual(['example value']);
    });

    it('should append to existing examples', () => {
      const schema = { type: 'string', examples: ['existing'] } as any;
      const result = SchemaBuilder.withExample(schema, 'new example');

      expect(result.examples).toEqual(['existing', 'new example']);
    });

    it('should handle non-array examples gracefully', () => {
      const schema = { type: 'string', examples: 'not an array' } as any;
      const result = SchemaBuilder.withExample(schema, 'new example');

      expect(result.examples).toEqual(['new example']);
    });
  });

  describe('withDefault', () => {
    it('should add default value', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withDefault(schema, 'default value');

      expect(result.default).toBe('default value');
    });
  });

  describe('withFormat', () => {
    it('should add format', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withFormat(schema, 'email');

      expect(result.format).toBe('email');
    });
  });

  describe('withPattern', () => {
    it('should add pattern', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withPattern(schema, '^[a-z]+$');

      expect(result.pattern).toBe('^[a-z]+$');
    });
  });

  describe('withEnum', () => {
    it('should add enum values', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withEnum(schema, ['a', 'b', 'c']);

      expect(result.enum).toEqual(['a', 'b', 'c']);
    });
  });

  describe('withRange', () => {
    it('should add inclusive minimum and maximum', () => {
      const schema = { type: 'number' } as any;
      const result = SchemaBuilder.withRange(schema, 0, 100);

      expect(result.minimum).toBe(0);
      expect(result.maximum).toBe(100);
    });

    it('should add exclusive minimum and maximum', () => {
      const schema = { type: 'number' } as any;
      const result = SchemaBuilder.withRange(schema, 0, 100, { exclusive: true });

      expect(result.exclusiveMinimum).toBe(0);
      expect(result.exclusiveMaximum).toBe(100);
    });

    it('should handle only minimum', () => {
      const schema = { type: 'number' } as any;
      const result = SchemaBuilder.withRange(schema, 0, undefined);

      expect(result.minimum).toBe(0);
      expect(result.maximum).toBeUndefined();
    });

    it('should handle only maximum', () => {
      const schema = { type: 'number' } as any;
      const result = SchemaBuilder.withRange(schema, undefined, 100);

      expect(result.minimum).toBeUndefined();
      expect(result.maximum).toBe(100);
    });
  });

  describe('withLength', () => {
    it('should add minLength and maxLength', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withLength(schema, 1, 100);

      expect(result.minLength).toBe(1);
      expect(result.maxLength).toBe(100);
    });

    it('should handle only minLength', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withLength(schema, 1, undefined);

      expect(result.minLength).toBe(1);
      expect(result.maxLength).toBeUndefined();
    });

    it('should handle only maxLength', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.withLength(schema, undefined, 100);

      expect(result.minLength).toBeUndefined();
      expect(result.maxLength).toBe(100);
    });
  });

  describe('object', () => {
    it('should create object schema', () => {
      const result = SchemaBuilder.object({ id: { type: 'string' }, name: { type: 'string' } } as any, ['id']);

      expect(result.type).toBe('object');
      expect(result.properties).toHaveProperty('id');
      expect(result.properties).toHaveProperty('name');
      expect(result.required).toEqual(['id']);
      expect(result.additionalProperties).toBe(false);
    });

    it('should create object without required', () => {
      const result = SchemaBuilder.object({ id: { type: 'string' } } as any);

      expect(result.required).toBeUndefined();
    });

    it('should create object with empty required', () => {
      const result = SchemaBuilder.object({ id: { type: 'string' } } as any, []);

      expect(result.required).toBeUndefined();
    });
  });

  describe('array', () => {
    it('should create array schema', () => {
      const result = SchemaBuilder.array({ type: 'string' } as any);

      expect(result.type).toBe('array');
      expect(result.items).toEqual({ type: 'string' });
    });

    it('should add constraints', () => {
      const result = SchemaBuilder.array({ type: 'string' } as any, { minItems: 1, maxItems: 10, uniqueItems: true });

      expect(result.minItems).toBe(1);
      expect(result.maxItems).toBe(10);
      expect(result.uniqueItems).toBe(true);
    });
  });

  describe('string', () => {
    it('should create string schema', () => {
      const result = SchemaBuilder.string();

      expect(result.type).toBe('string');
    });

    it('should add constraints', () => {
      const result = SchemaBuilder.string({
        minLength: 1,
        maxLength: 100,
        pattern: '^[a-z]+$',
        format: 'email',
        enum: ['a', 'b'],
      });

      expect(result.minLength).toBe(1);
      expect(result.maxLength).toBe(100);
      expect(result.pattern).toBe('^[a-z]+$');
      expect(result.format).toBe('email');
      expect(result.enum).toEqual(['a', 'b']);
    });
  });

  describe('number', () => {
    it('should create number schema', () => {
      const result = SchemaBuilder.number();

      expect(result.type).toBe('number');
    });

    it('should add constraints', () => {
      const result = SchemaBuilder.number({
        minimum: 0,
        maximum: 100,
        exclusiveMinimum: -1,
        exclusiveMaximum: 101,
        multipleOf: 5,
      });

      expect(result.minimum).toBe(0);
      expect(result.maximum).toBe(100);
      expect(result.exclusiveMinimum).toBe(-1);
      expect(result.exclusiveMaximum).toBe(101);
      expect(result.multipleOf).toBe(5);
    });
  });

  describe('integer', () => {
    it('should create integer schema', () => {
      const result = SchemaBuilder.integer();

      expect(result.type).toBe('integer');
    });

    it('should add constraints', () => {
      const result = SchemaBuilder.integer({
        minimum: 0,
        maximum: 100,
      });

      expect(result.minimum).toBe(0);
      expect(result.maximum).toBe(100);
    });
  });

  describe('boolean', () => {
    it('should create boolean schema', () => {
      const result = SchemaBuilder.boolean();

      expect(result.type).toBe('boolean');
    });
  });

  describe('null', () => {
    it('should create null schema', () => {
      const result = SchemaBuilder.null();

      expect(result.type).toBe('null');
    });
  });

  describe('flatten', () => {
    it('should flatten nested oneOf', () => {
      const schema = {
        oneOf: [{ type: 'string' }, { oneOf: [{ type: 'number' }, { type: 'boolean' }] }],
      } as any;
      const result = SchemaBuilder.flatten(schema);

      expect(result.oneOf).toHaveLength(3);
    });

    it('should flatten nested anyOf', () => {
      const schema = {
        anyOf: [{ type: 'string' }, { anyOf: [{ type: 'number' }, { type: 'boolean' }] }],
      } as any;
      const result = SchemaBuilder.flatten(schema);

      expect(result.anyOf).toHaveLength(3);
    });

    it('should flatten nested allOf', () => {
      const schema = {
        allOf: [
          { type: 'object', properties: { a: { type: 'string' } } },
          { allOf: [{ properties: { b: { type: 'number' } } }] },
        ],
      } as any;
      const result = SchemaBuilder.flatten(schema);

      expect(result.allOf).toHaveLength(2);
    });

    it('should respect maxDepth', () => {
      const schema = {
        oneOf: [{ oneOf: [{ oneOf: [{ type: 'string' }] }] }],
      } as any;
      const result = SchemaBuilder.flatten(schema, 1);

      // Should only flatten one level
      expect(result.oneOf).toBeDefined();
    });

    it('should handle schema without composition', () => {
      const schema = { type: 'string' } as any;
      const result = SchemaBuilder.flatten(schema);

      expect(result.type).toBe('string');
    });

    it('should keep the order of members, and flatten the lists of other keywords in them', () => {
      const s = (title: string) => ({ title });
      const schema = {
        oneOf: [s('a'), { oneOf: [s('b'), { oneOf: [s('c')] }, s('d')] }, { anyOf: [{ anyOf: [s('e'), true] }, null] }],
      } as any;

      expect(SchemaBuilder.flatten(schema)).toEqual({
        oneOf: [s('a'), s('b'), s('c'), s('d'), { anyOf: [s('e'), true, null] }],
      });
    });

    it('should take the list of the deepest level as it is', () => {
      const nested = (levels: number): any => ({ oneOf: [levels > 1 ? nested(levels - 1) : { type: 'string' }] });

      expect(SchemaBuilder.flatten(nested(5), 0)).toEqual(nested(5));
      expect(SchemaBuilder.flatten(nested(5), 1)).toEqual(nested(4));
      expect(SchemaBuilder.flatten(nested(5), 3)).toEqual(nested(2));
      expect(SchemaBuilder.flatten(nested(5), 4)).toEqual(nested(1));
      expect(SchemaBuilder.flatten(nested(5), 9)).toEqual(nested(1));
    });

    it('should leave a keyword that is no list as it is', () => {
      const schema = { oneOf: { type: 'string' }, anyOf: [{ anyOf: 1 }] } as any;

      expect(SchemaBuilder.flatten(schema)).toEqual(schema);
    });
  });

  describe('simplify', () => {
    it('should remove empty required array', () => {
      const schema = { type: 'object', required: [] } as any;
      const result = SchemaBuilder.simplify(schema);

      expect(result.required).toBeUndefined();
    });

    it('should remove empty properties object', () => {
      const schema = { type: 'object', properties: {} } as any;
      const result = SchemaBuilder.simplify(schema);

      expect(result.properties).toBeUndefined();
    });

    it('should remove empty examples array', () => {
      const schema = { type: 'string', examples: [] } as any;
      const result = SchemaBuilder.simplify(schema);

      expect(result.examples).toBeUndefined();
    });

    it('should remove duplicate title when matching description', () => {
      const schema = { type: 'string', title: 'Same', description: 'Same' } as any;
      const result = SchemaBuilder.simplify(schema);

      expect(result.title).toBeUndefined();
      expect(result.description).toBe('Same');
    });

    it('should keep title when different from description', () => {
      const schema = { type: 'string', title: 'Title', description: 'Desc' } as any;
      const result = SchemaBuilder.simplify(schema);

      expect(result.title).toBe('Title');
      expect(result.description).toBe('Desc');
    });

    it('should keep non-empty collections', () => {
      const schema = {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        examples: ['example'],
      } as any;
      const result = SchemaBuilder.simplify(schema);

      expect(result.properties).toHaveProperty('id');
      expect(result.required).toEqual(['id']);
      expect(result.examples).toEqual(['example']);
    });
  });

  describe('truncateDepth', () => {
    const deepSchema = () =>
      ({
        type: 'object',
        properties: {
          level1: {
            type: 'object',
            description: 'first level',
            properties: {
              level2: {
                type: 'object',
                properties: {
                  level3: { type: 'string' },
                },
                required: ['level3'],
              },
            },
          },
        },
      }) as any;

    it('should be a no-op when the schema is shallower than maxDepth', () => {
      const schema = deepSchema();
      const result = SchemaBuilder.truncateDepth(schema, 10);

      expect(result).toEqual(schema);
    });

    it('should not mutate the input schema', () => {
      const schema = deepSchema();
      const snapshot = JSON.parse(JSON.stringify(schema));
      SchemaBuilder.truncateDepth(schema, 1);

      expect(schema).toEqual(snapshot);
    });

    it('should strip children at maxDepth and append a truncation note', () => {
      const result = SchemaBuilder.truncateDepth(deepSchema(), 1) as any;

      const level1 = result.properties.level1;
      expect(level1.type).toBe('object');
      expect(level1.properties).toBeUndefined();
      expect(level1.description).toBe('first level [Truncated: nested schema exceeds maxSchemaDepth]');
    });

    it('should add a truncation note when there is no existing description', () => {
      const result = SchemaBuilder.truncateDepth(deepSchema(), 2) as any;

      const level2 = result.properties.level1.properties.level2;
      expect(level2.properties).toBeUndefined();
      expect(level2.required).toBeUndefined();
      expect(level2.description).toBe('[Truncated: nested schema exceeds maxSchemaDepth]');
    });

    it('should truncate the root at maxDepth 0', () => {
      const result = SchemaBuilder.truncateDepth(deepSchema(), 0) as any;

      expect(result.type).toBe('object');
      expect(result.properties).toBeUndefined();
      expect(result.description).toContain('Truncated');
    });

    it('should count array items as a depth level', () => {
      const schema = {
        type: 'array',
        items: {
          type: 'object',
          properties: { name: { type: 'string' } },
        },
      } as any;
      const result = SchemaBuilder.truncateDepth(schema, 1) as any;

      expect(result.items.type).toBe('object');
      expect(result.items.properties).toBeUndefined();
      expect(result.items.description).toContain('Truncated');
    });

    it('should traverse tuple-style items arrays', () => {
      const schema = {
        type: 'array',
        items: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'number' }],
      } as any;
      const result = SchemaBuilder.truncateDepth(schema, 1) as any;

      expect(result.items[0].properties).toBeUndefined();
      expect(result.items[0].description).toContain('Truncated');
      expect(result.items[1]).toEqual({ type: 'number' });
    });

    it('should traverse composition members and not, keeping what a cut member allowed', () => {
      const schema = {
        oneOf: [{ type: 'object', properties: { a: { type: 'string' } } }],
        anyOf: [{ type: 'object', properties: { b: { type: 'string' } } }],
        allOf: [{ type: 'object', properties: { c: { type: 'string' } } }],
        not: { type: 'object', properties: { d: { type: 'string' } } },
      } as any;
      const result = SchemaBuilder.truncateDepth(schema, 1) as any;

      expect(result.anyOf[0].properties).toBeUndefined();
      expect(result.allOf[0].properties).toBeUndefined();
      // A cut member matches more: the oneOf, beside an anyOf, and the not are left out
      expect(result.oneOf).toBeUndefined();
      expect(result.allOf).toHaveLength(1);
      expect(result.not).toBeUndefined();
    });

    it('should traverse object-valued additionalProperties', () => {
      const schema = {
        type: 'object',
        additionalProperties: {
          type: 'object',
          properties: { nested: { type: 'string' } },
        },
      } as any;
      const result = SchemaBuilder.truncateDepth(schema, 1) as any;

      expect(result.additionalProperties.properties).toBeUndefined();
      expect(result.additionalProperties.description).toContain('Truncated');
    });

    it('should leave leaf nodes and boolean additionalProperties untouched', () => {
      const schema = {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', description: 'kept' } },
      } as any;
      const result = SchemaBuilder.truncateDepth(schema, 5) as any;

      expect(result.additionalProperties).toBe(false);
      expect(result.properties.id).toEqual({ type: 'string', description: 'kept' });
    });
  });
});

describe('SchemaBuilder.truncateDepth of many schemas that share a value', () => {
  it.each(['properties', 'dependencies'])('lists the names in `%s` once, not for each schema it cuts', (keyword) => {
    let listed = 0;
    const shared = new Proxy({ a: { type: 'string' }, b: { type: 'integer' } } as object, {
      ownKeys: (target) => {
        listed++;
        return Reflect.ownKeys(target);
      },
    });
    const names = Array.from({ length: 50 }, (_, index) => `p${index}`);
    const schema = {
      type: 'object',
      properties: Object.fromEntries(names.map((name) => [name, { type: 'object', [keyword]: shared }])),
    };

    const cut = SchemaBuilder.truncateDepth(schema as JsonSchema, 1);
    expect(Object.keys(cut.properties ?? {})).toEqual(names);
    expect(cut.properties?.['p49']).toEqual({ type: 'object', description: TRUNCATION_NOTE });
    expect(listed).toBe(1);
  });
});

describe('SchemaBuilder.truncateDepth cycle safety', () => {
  it('should terminate on circular schema graphs instead of throwing', () => {
    const node: any = { type: 'object', properties: { value: { type: 'string' } } };
    node.properties.next = node; // self-referential cycle

    const result = SchemaBuilder.truncateDepth(node, 3) as any;

    expect(result.properties.next.properties.next.properties.next.description).toContain('Truncated');
  });
});

describe('SchemaBuilder.truncateDepth 2020-12 keyword coverage', () => {
  const deep = { type: 'object', properties: { inner: { type: 'string' } } } as any;

  it('should truncate schemas under patternProperties', () => {
    const result = SchemaBuilder.truncateDepth({ type: 'object', patternProperties: { '^x-': deep } } as any, 1) as any;

    expect(result.patternProperties['^x-'].properties).toBeUndefined();
    expect(result.patternProperties['^x-'].description).toContain('Truncated');
  });

  it('should truncate schemas under $defs and definitions', () => {
    const result = SchemaBuilder.truncateDepth({ $defs: { Node: deep }, definitions: { Legacy: deep } } as any, 1) as any;

    expect(result.$defs.Node.properties).toBeUndefined();
    expect(result.definitions.Legacy.properties).toBeUndefined();
  });

  it('should truncate schemas under dependentSchemas', () => {
    const result = SchemaBuilder.truncateDepth({ type: 'object', dependentSchemas: { flag: deep } } as any, 1) as any;

    expect(result.dependentSchemas.flag.properties).toBeUndefined();
  });

  it('should truncate schemas under dependencies, and keep its lists of property names', () => {
    const dependencies = { flag: deep, a: ['b'] };
    const result = SchemaBuilder.truncateDepth({ type: 'object', dependencies } as any, 1) as any;

    expect(result.dependencies.flag.properties).toBeUndefined();
    expect(result.dependencies.a).toEqual(['b']);
    expect(result.dependencies.a).not.toBe(dependencies.a);
    // At the last level the schemas go, but a list of names is no level
    expect(SchemaBuilder.truncateDepth({ dependencies: { a: ['b'] } } as any, 0)).toEqual({ dependencies: { a: ['b'] } });
    expect(SchemaBuilder.truncateDepth({ dependencies } as any, 0)).not.toHaveProperty('dependencies');
  });

  it('should truncate schemas under prefixItems', () => {
    const result = SchemaBuilder.truncateDepth({ type: 'array', prefixItems: [deep, { type: 'number' }] } as any, 1) as any;

    expect(result.prefixItems[0].properties).toBeUndefined();
    expect(result.prefixItems[1]).toEqual({ type: 'number' });
  });

  it('should truncate schemas under then/else, propertyNames, and contains, and leave out an if a cut loosened', () => {
    const result = SchemaBuilder.truncateDepth(
      {
        then: deep,
        else: deep,
        propertyNames: { pattern: '^a' },
        contains: deep,
      } as any,
      1,
    ) as any;

    expect(result.then.properties).toBeUndefined();
    expect(result.else.properties).toBeUndefined();
    expect(result.contains.properties).toBeUndefined();
    expect(result.propertyNames).toEqual({ pattern: '^a' }); // leaf: untouched
    expect(SchemaBuilder.truncateDepth({ if: deep, then: deep, else: deep } as any, 1)).toEqual({});
  });

  it('should strip deep keyword children at the truncation boundary', () => {
    const schema = {
      type: 'object',
      properties: {
        level1: { type: 'object', patternProperties: { '^x-': deep }, $defs: { N: deep } },
      },
    } as any;
    const result = SchemaBuilder.truncateDepth(schema, 1) as any;

    expect(result.properties.level1.patternProperties).toBeUndefined();
    expect(result.properties.level1.$defs).toBeUndefined();
    expect(result.properties.level1.description).toContain('Truncated');
  });
});

describe('SchemaBuilder.truncateDepth depth-bound validation', () => {
  const deep = { type: 'object', properties: { inner: { type: 'object', properties: { leaf: { type: 'string' } } } } } as any;

  it('should fall back to the default bound for NaN', () => {
    const node: any = { type: 'object', properties: { value: { type: 'string' } } };
    node.properties.next = node; // circular: unbounded traversal would hang

    const result = SchemaBuilder.truncateDepth(node, NaN) as any;

    expect(JSON.stringify(result)).toContain('Truncated'); // bounded at the default of 10
  });

  it('should fall back to the default bound for Infinity', () => {
    const node: any = { type: 'object', properties: { value: { type: 'string' } } };
    node.properties.next = node;

    const result = SchemaBuilder.truncateDepth(node, Infinity) as any;

    expect(JSON.stringify(result)).toContain('Truncated');
  });

  it('should floor fractional depths', () => {
    const result = SchemaBuilder.truncateDepth(deep, 1.9) as any;

    // floors to 1: level-1 children stripped
    expect(result.properties.inner.properties).toBeUndefined();
  });

  it('should clamp negative depths to 0 (root truncation)', () => {
    const result = SchemaBuilder.truncateDepth(deep, -5) as any;

    expect(result.properties).toBeUndefined();
    expect(result.description).toContain('Truncated');
  });

  it('should truncate schemas under contentSchema', () => {
    const schema = {
      type: 'string',
      contentMediaType: 'application/json',
      contentSchema: deep,
    } as any;
    const result = SchemaBuilder.truncateDepth(schema, 1) as any;

    expect(result.contentSchema.properties).toBeUndefined();
    expect(result.contentSchema.description).toContain('Truncated');
  });
});

describe('SchemaBuilder copies of shared, circular and deeply nested schemas', () => {
  const nested = (levels: number): any => {
    let schema: any = { type: 'string' };
    for (let level = 0; level < levels; level++) schema = { type: 'array', items: schema };
    return schema;
  };

  it('clones a schema for each place it is in', () => {
    const shared = { type: 'string', enum: ['a'] };
    const result = SchemaBuilder.clone({ properties: { a: shared, b: shared } } as any) as any;

    expect(result).toEqual({ properties: { a: shared, b: shared } });
    expect(result.properties.a).not.toBe(result.properties.b);
  });

  it('clones a schema of any depth, or refuses it where JSON of the engine cannot be nested so deeply', () => {
    let outcome: unknown = 'cloned';
    try {
      SchemaBuilder.removeRefs(nested(100_000));
    } catch (error: unknown) {
      outcome = error;
    }
    const refusal = new SchemaError('The schema is nested too deeply to copy (maximum call stack size exceeded).');
    expect(['cloned', refusal]).toContainEqual(outcome);
  });

  it('refuses to clone a schema that contains itself, or repeats too much text', () => {
    const node: any = { type: 'object', properties: {} };
    node.properties.self = node;
    expect(() => SchemaBuilder.clone(node)).toThrow(
      new SchemaError('The schema cannot be copied: A value that holds itself cannot be written as JSON.'),
    );
    const long = { description: 'x'.repeat(20_000_000) };
    expect(() => SchemaBuilder.simplify({ anyOf: [long, long, long, long] } as any)).toThrow(
      /^The schema cannot be copied: it repeats texts, .* more than 50000000 characters when copied\.$/,
    );
  });

  it('passes on an error that is not about the nesting', () => {
    const schema = { properties: Object.defineProperty({}, 'a', { enumerable: true, get: () => { throw new RangeError('no such property'); } }) };
    expect(() => SchemaBuilder.truncateDepth(schema as any, 3)).toThrow(new RangeError('no such property'));
  });

  it('cuts a schema at any depth the call stack has room for', () => {
    expect(SchemaBuilder.truncateDepth(nested(500), 1000)).toEqual(nested(500));
    expect(() => SchemaBuilder.truncateDepth(nested(100_000), 1e6)).toThrow(
      new SchemaError('The schema is nested too deeply to cut it at depth 1000000 (maximum call stack size exceeded).'),
    );
  });

  it('trims a schema of any depth', () => {
    let trimmed = SchemaBuilder.stripExamples({ properties: { deep: nested(100_000) }, examples: [1] } as any) as any;
    trimmed = trimmed.properties.deep;
    let levels = 0;
    for (; trimmed.items; trimmed = trimmed.items) levels++;
    expect([levels, trimmed]).toEqual([100_000, { type: 'string' }]);
  });

  it('makes a new root for the only schema of a merge or a union', () => {
    const schema = { type: 'string', enum: ['a'] } as any;
    for (const result of [SchemaBuilder.merge([schema]), SchemaBuilder.union([schema])]) {
      expect(result).toEqual(schema);
      expect(result).not.toBe(schema);
    }
    expect(SchemaBuilder.union([false as any])).toBe(false);
  });

  it('merges what has the type JSON Schema gives it, and any property name', () => {
    const schemas = [
      true,
      null,
      { properties: JSON.parse('{ "__proto__": { "type": "string" }, "a": {} }'), required: ['a'] },
      { properties: 'none', required: 'a' },
      { properties: { a: { type: 'integer' } }, required: ['b', 'a'] },
    ] as any[];
    expect(JSON.stringify(SchemaBuilder.merge(schemas))).toBe(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"a":{"type":"integer"}},"required":["a","b"]}',
    );
  });
});

describe('SchemaBuilder.truncateDepth and the text of a schema', () => {
  const text = 'x'.repeat(4_000_000);

  it('counts a text for each schema that has it, up to 10 million characters or 400 for each node', () => {
    const shared = { description: text };
    const twice = { anyOf: [shared, shared] } as any;
    const often = { anyOf: [shared, shared, shared] } as any;
    expect(SchemaBuilder.truncateDepth(twice, 5, { maxNodes: 100 })).toEqual(twice);
    expect(() => SchemaBuilder.truncateDepth(often, 5, { maxNodes: 25_000 })).toThrow(
      expect.objectContaining({
        name: 'SchemaError',
        message: expect.stringMatching(/^Depth truncation of a schema gives it more than 10000000 characters of text, /),
        context: { maxNodes: 25_000, maxText: 10_000_000 },
      }),
    );
    for (const maxNodes of [31_000, Infinity, undefined]) expect(SchemaBuilder.truncateDepth(often, 5, { maxNodes })).toEqual(often);
  });

  it('counts names, and texts in the value of a keyword', () => {
    for (const schema of [
      { properties: { [text]: {}, [`${text}a`]: {}, [`${text}b`]: {} } },
      { [`x-${text}`]: 1, [`x-${text}a`]: 1, [`x-${text}b`]: 1 },
      { enum: [text, text, text] },
      { items: [[text, text, text]] },
      { default: { [text]: [text], a: text } },
    ]) {
      expect(() => SchemaBuilder.truncateDepth(schema as any, 5, { maxNodes: 100 })).toThrow(/characters of text/);
    }
  });

  it('gives a generated schema a smaller depth when the texts below are too long', async () => {
    const Note = { type: 'object', description: text, properties: { a: { type: 'string' } } };
    const lists = { type: 'array', items: { anyOf: [1, 2, 3].map(() => ({ $ref: '#/components/schemas/Note' })) } };
    const responses = { 200: { description: 'ok', content: { 'application/json': { schema: lists } } } };
    const document = { openapi: '3.1.0', info: { title: 'Notes', version: '1' }, paths: { '/notes': { get: { responses } } }, components: { schemas: { Note } } };
    const generator = await OpenAPIToolGenerator.fromJSON(document);
    const [tool] = await generator.generateTools();
    expect(tool.outputSchema).toMatchObject({ type: 'array', items: { description: TRUNCATION_NOTE } });
    expect(generator.getDiagnostics()).toContainEqual(expect.objectContaining({ code: 'SCHEMA_DEPTH_REDUCED' }));
  });
});

describe('SchemaBuilder trimming on circular and shared schemas', () => {
  it('terminates on circular schema graphs, reusing the produced copy', () => {
    const node: any = { type: 'object', description: 'a somewhat long description', properties: {} };
    node.properties.self = node;

    const result = SchemaBuilder.capDescriptions(node, 10) as any;

    expect(result.description).toHaveLength(10);
    expect(result.properties.self).toBe(result); // cycle preserved on the copy
  });

  it('never emits a truncated description longer than the bound', () => {
    const result = SchemaBuilder.capDescriptions({ type: 'string', description: 'x'.repeat(50) } as any, 10) as any;

    expect(result.description).toHaveLength(10);
    expect(result.description!.endsWith('…')).toBe(true);
  });
});

describe('SchemaBuilder trimming transforms', () => {
  describe('limitProperties', () => {
    const wide = () =>
      ({
        type: 'object',
        description: 'A wide object.',
        properties: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' }, d: { type: 'string' } },
        required: ['a', 'c', 'd'],
      }) as any;

    it('keeps the first N properties, prunes required, and notes the drop', () => {
      const result = SchemaBuilder.limitProperties(wide(), 2) as any;

      expect(Object.keys(result.properties)).toEqual(['a', 'b']);
      expect(result.required).toEqual(['a']);
      expect(result.description).toBe('A wide object. [2 additional properties omitted: exceeds maxProperties]');
    });

    it('uses singular wording and adds a description when absent', () => {
      const schema = { type: 'object', properties: { a: {}, b: {} } } as any;
      const result = SchemaBuilder.limitProperties(schema, 1) as any;

      expect(result.description).toBe('[1 additional property omitted: exceeds maxProperties]');
    });

    it('drops required entirely when no kept property remains required', () => {
      const schema = { type: 'object', properties: { a: {}, b: {} }, required: ['b'] } as any;
      const result = SchemaBuilder.limitProperties(schema, 1) as any;

      expect(result.required).toBeUndefined();
    });

    it('is a no-op at or under the bound and walks nested objects', () => {
      const nested = {
        type: 'object',
        properties: {
          child: { type: 'object', properties: { x: {}, y: {}, z: {} } },
        },
      } as any;
      const result = SchemaBuilder.limitProperties(nested, 2) as any;

      expect(Object.keys(result.properties)).toEqual(['child']); // root under bound
      expect(Object.keys(result.properties.child.properties)).toEqual(['x', 'y']);
    });

    it('clamps non-finite and fractional bounds', () => {
      const schema = { type: 'object', properties: { a: {}, b: {}, c: {} } } as any;

      expect(Object.keys((SchemaBuilder.limitProperties(schema, NaN) as any).properties)).toHaveLength(3);
      expect(Object.keys((SchemaBuilder.limitProperties(schema, 2.9) as any).properties)).toHaveLength(2);
      expect(Object.keys((SchemaBuilder.limitProperties(schema, 0) as any).properties)).toHaveLength(1); // floor 1
    });

    it('skips nodes without properties', () => {
      const schema = { type: 'string', description: 'leaf' } as any;

      expect(SchemaBuilder.limitProperties(schema, 1)).toEqual(schema);
    });

    describe('keeps accepting the properties it leaves out', () => {
      const note = '[1 additional property omitted: exceeds maxProperties]';
      const ab = { properties: { a: {}, b: {} } };
      const a = { properties: { a: {} }, description: note };
      const limit = (schema: object) => SchemaBuilder.limitProperties(schema as any, 1);

      it.each([
        [false, undefined],
        [{ type: 'boolean' }, undefined],
        [true, true],
        [{}, {}],
      ])('beside %j for the others', (rest, kept) => {
        for (const key of ['additionalProperties', 'unevaluatedProperties']) {
          expect(limit({ ...ab, [key]: rest })).toEqual({ ...a, ...(kept !== undefined && { [key]: kept }) });
          expect(limit({ properties: { a: {} }, [key]: rest })).toEqual({ properties: { a: {} }, [key]: rest });
        }
      });

      it.each<[string, object, object]>([
        ['`not`', { not: ab }, {}],
        ['`oneOf`', { oneOf: [ab, { type: 'null' }] }, { anyOf: [a, { type: 'null' }] }],
        ['`if`', { if: ab, then: { type: 'object' }, else: {}, title: 't' }, { title: 't' }],
        ['`contains`', { contains: ab, maxContains: 2 }, { contains: a }],
        ['`unevaluatedProperties`', { allOf: [ab], unevaluatedProperties: false }, { allOf: [a] }],
        ['`not`, further down', { not: { items: { anyOf: [ab] } } }, {}],
      ])('below %s', (_, schema, expected) => {
        expect(limit(schema)).toEqual(expected);
        expect(limit({ properties: { p: schema } })).toEqual({ properties: { p: expected } });
      });

      it('but not below a definition, or beside one', () => {
        const schema = { $defs: { ab }, not: { type: 'null' }, oneOf: [{ $ref: '#/$defs/ab' }] };
        expect(limit(schema)).toEqual({ ...schema, $defs: { ab: a } });
      });

      it('for every schema that shares them', () => {
        const all = { anyOf: [{ not: ab }, { contains: ab, maxContains: 1 }] };
        expect(limit(all)).toEqual({ anyOf: [{}, { contains: a }] });
      });

      it('in a schema that contains itself', () => {
        const node: any = { properties: { self: {}, b: {} }, additionalProperties: false };
        node.properties.self = { oneOf: [node, { type: 'null' }] };
        const result = limit(node) as any;
        expect(Object.keys(result)).toEqual(['properties', 'description']);
        expect(result.properties.self.anyOf[0]).toBe(result);
      });
    });
  });

  describe('capDescriptions', () => {
    it('truncates long descriptions everywhere with an ellipsis', () => {
      const schema = {
        type: 'object',
        description: 'A very long root description indeed',
        properties: { a: { type: 'string', description: 'short' } },
      } as any;
      const result = SchemaBuilder.capDescriptions(schema, 10) as any;

      expect(result.description).toBe('A very lo…'); // exactly 10 chars, ellipsis included
      expect(result.properties.a.description).toBe('short');
    });

    it('clamps non-finite bounds to no-op', () => {
      const schema = { type: 'string', description: 'keep me intact' } as any;

      expect((SchemaBuilder.capDescriptions(schema, Infinity) as any).description).toBe('keep me intact');
    });
  });

  describe('walker coverage across compositions and tuples', () => {
    it('applies transforms inside oneOf members and tuple items', () => {
      const schema = {
        oneOf: [{ type: 'string', examples: ['a'] }],
        anyOf: [{ type: 'integer', examples: [1] }],
        allOf: [{ type: 'object', examples: [{}] }],
        items: [{ type: 'string', examples: ['t'] }, { type: 'number' }],
      } as any;
      const result = SchemaBuilder.stripExamples(schema) as any;

      expect(result.oneOf[0].examples).toBeUndefined();
      expect(result.anyOf[0].examples).toBeUndefined();
      expect(result.allOf[0].examples).toBeUndefined();
      expect(result.items[0].examples).toBeUndefined();
      expect(result.items[1]).toEqual({ type: 'number' });
    });

    it('leaves what is no schema as it is: names in `dependencies`, booleans', () => {
      const schema = { dependencies: { a: ['b'], c: { examples: [1] } }, items: [true, ['a']], oneOf: { examples: [1] } } as any;

      expect(SchemaBuilder.stripExamples(schema)).toEqual({ ...schema, dependencies: { a: ['b'], c: {} } });
    });
  });

  describe('stripExamples', () => {
    it('removes examples arrays at every level', () => {
      const schema = {
        type: 'object',
        examples: [{ a: 1 }],
        properties: {
          a: { type: 'string', examples: ['x'], default: 'kept' },
          list: { type: 'array', items: { type: 'string', examples: ['y'] } },
        },
      } as any;
      const result = SchemaBuilder.stripExamples(schema) as any;

      expect(result.examples).toBeUndefined();
      expect(result.properties.a.examples).toBeUndefined();
      expect(result.properties.a.default).toBe('kept');
      expect(result.properties.list.items.examples).toBeUndefined();
    });
  });
});

describe('SchemaBuilder.truncateDepth materialization and node budget (issue #48)', () => {
  const { SchemaError } = require('../errors');

  it('returns a fresh tree that shares no schema object with its input or itself', () => {
    const shared = { type: 'string', format: 'uuid' };
    const schema = { type: 'object', properties: { a: shared, b: shared } } as any;
    const result = SchemaBuilder.truncateDepth(schema, 10) as any;

    expect(result).toEqual(schema);
    expect(result.properties.a).not.toBe(shared);
    expect(result.properties.a).not.toBe(result.properties.b);
    result.properties.a.description = 'changed';
    expect(result.properties.b.description).toBeUndefined();
    expect(shared).toEqual({ type: 'string', format: 'uuid' });
  });

  it('counts every JSON value it keeps against maxNodes and throws a SchemaError past it', () => {
    // The root, its `type`, the `properties` map, and each property with its `type`
    const schema = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } } as any;

    expect(SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 7 })).toEqual(schema);
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 6 })).toThrow(SchemaError);
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 6 })).toThrow(
      /node budget of 6 \(maxSchemaNodes\)/,
    );
    // Values dropped by the depth cut are not counted: the root keeps `type` and gains the note
    expect(() => SchemaBuilder.truncateDepth(schema, 0, { maxNodes: 3 })).not.toThrow();
    expect(() => SchemaBuilder.truncateDepth(schema, 0, { maxNodes: 2 })).toThrow(/node budget of 2 /);
  });

  it('stops early on a reused subschema that would expand past the budget', () => {
    // 30 levels, each referencing the next twice: 2^31 nodes if fully expanded
    let level: any = { type: 'string' };
    for (let i = 0; i < 30; i++) level = { type: 'object', properties: { left: level, right: level } };

    expect(() => SchemaBuilder.truncateDepth(level, 40, { maxNodes: 1000 })).toThrow(SchemaError);
  });

  it('floors fractional budgets and treats absent or non-finite ones as unbounded', () => {
    // 5 values: the root, its `type`, `properties`, `a`, and `a.type`
    const schema = { type: 'object', properties: { a: { type: 'string' } } } as any;

    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 5.9 })).not.toThrow();
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 4.9 })).toThrow(/node budget of 4 /);
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 0 })).toThrow(/node budget of 1 /);
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: Infinity })).not.toThrow();
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: NaN })).not.toThrow();
  });

  it('copies keyword values too, so no object is shared — not even a value a $ref resolved', () => {
    const shared = { nested: { list: [1, 2] } };
    const schema = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'object', default: shared, examples: [shared], 'x-extra': shared } },
    } as any;

    const result = SchemaBuilder.truncateDepth(schema, 10) as any;

    expect(result).toEqual(schema);
    const a = result.properties.a;
    expect(a.default).not.toBe(shared);
    expect(a.examples[0]).not.toBe(a.default);
    expect(a['x-extra'].nested.list).not.toBe(shared.nested.list);
    expect(result.required).not.toBe(schema.required);
  });

  it('counts the values inside keywords against maxNodes, so a value with shared children stays bounded', () => {
    // The schema object, its `type`, then `enum`'s array and its two strings
    const schema = { type: 'string', enum: ['a', 'b'] } as any;
    expect(SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 5 })).toEqual(schema);
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 4 })).toThrow(
      /node budget of 4 \(maxSchemaNodes\)/,
    );

    // A `default` whose 40 levels each reference the next twice: 2^41 values
    let value: any = { leaf: true };
    for (let i = 0; i < 40; i++) value = { left: value, right: value };
    const schemaWithValue = { type: 'object', default: value } as any;
    expect(() => SchemaBuilder.truncateDepth(schemaWithValue, 10, { maxNodes: 100000 })).toThrow(SchemaError);
  });

  it('drops a reference back to an enclosing value, and rejects values nested past 1000 levels', () => {
    const tree: any = { name: 'root' };
    tree.self = tree;
    const result = SchemaBuilder.truncateDepth({ type: 'object', default: tree } as any, 10) as any;
    expect(JSON.stringify(result)).toBe('{"type":"object","default":{"name":"root"}}');

    let deep: any = 'bottom';
    for (let i = 0; i < 1001; i++) deep = [deep];
    expect(() => SchemaBuilder.truncateDepth({ type: 'array', default: deep } as any, 10)).toThrow(
      'The `default` value of a schema is nested more than 1000 levels deep.',
    );
  });

  it('copies the values of a node at the depth limit, dropping only its child schemas', () => {
    const shared = ['x'];
    const schema = {
      type: 'object',
      properties: { a: { type: 'object', enum: shared, required: ['b'], properties: { b: { type: 'string' } } } },
    } as any;

    const result = SchemaBuilder.truncateDepth(schema, 1) as any;

    expect(result.properties.a.enum).toEqual(['x']);
    expect(result.properties.a.enum).not.toBe(shared);
    expect(result.properties.a.required).toBeUndefined();
    expect(result.properties.a.properties).toBeUndefined();
  });

  it('counts each hole of an array as the null it serializes as', () => {
    // Without that, a million holes passed a budget of 2 — and serialized a million nulls
    expect(() => SchemaBuilder.truncateDepth({ default: new Array(1_000_000) } as any, 10, { maxNodes: 2 })).toThrow(
      /node budget of 2 /,
    );
    // The root, `allOf`, its hole, and its member with `type`
    // eslint-disable-next-line no-sparse-arrays
    const schema = { allOf: [, { type: 'string' }] } as any;
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 5 })).not.toThrow();
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 4 })).toThrow(/node budget of 4 /);
    expect(() => SchemaBuilder.truncateDepth({ anyOf: new Array(1e9) } as any, 10, { maxNodes: 1000 })).toThrow(
      /node budget of 1000 /,
    );
  });

  it('counts a boolean schema as one value', () => {
    // The root, the `properties` map, and `true`
    const schema = { properties: { a: true } } as any;

    expect(SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 3 })).toEqual(schema);
    expect(() => SchemaBuilder.truncateDepth(schema, 10, { maxNodes: 2 })).toThrow(/node budget of 2 /);
  });

  it('copies a nested tuple array (not a schema) as a value', () => {
    const inner = [{ type: 'string' }];
    const result = SchemaBuilder.truncateDepth({ type: 'array', items: [inner] } as any, 10) as any;

    expect(result.items[0]).toEqual(inner);
    expect(result.items[0]).not.toBe(inner);
    expect(result.items[0][0]).not.toBe(inner[0]);
  });
});

describe('resolveSchemaLimits', () => {
  const { resolveSchemaLimits, DEFAULT_MAX_SCHEMA_NODES } = require('../schema-builder');

  it('defaults to depth 10 and the default node budget', () => {
    expect(resolveSchemaLimits({})).toEqual({ maxDepth: 10, maxNodes: DEFAULT_MAX_SCHEMA_NODES });
    expect(DEFAULT_MAX_SCHEMA_NODES).toBe(25_000);
  });

  it('normalizes the depth exactly as truncateDepth applies it, with a floor of 1', () => {
    expect(resolveSchemaLimits({ maxSchemaDepth: 0 }).maxDepth).toBe(1);
    expect(resolveSchemaLimits({ maxSchemaDepth: 3.7 }).maxDepth).toBe(3);
    expect(resolveSchemaLimits({ maxSchemaDepth: Infinity }).maxDepth).toBe(10);
    expect(resolveSchemaLimits({ maxSchemaDepth: NaN }).maxDepth).toBe(10);
  });

  it('lets Infinity disable the node budget and falls back to the default for NaN', () => {
    expect(resolveSchemaLimits({ maxSchemaNodes: Infinity }).maxNodes).toBe(Infinity);
    expect(resolveSchemaLimits({ maxSchemaNodes: NaN }).maxNodes).toBe(DEFAULT_MAX_SCHEMA_NODES);
    expect(resolveSchemaLimits({ maxSchemaNodes: 2.5 }).maxNodes).toBe(2);
    expect(resolveSchemaLimits({ maxSchemaNodes: -4 }).maxNodes).toBe(1);
  });
});

describe('omitMarkedProperties: the examples of a schema', () => {
  const omit = (schema: object, keyword: 'readOnly' | 'writeOnly' = 'readOnly') =>
    SchemaBuilder.omitMarkedProperties(schema as any, keyword) as any;
  const id = { type: 'integer', readOnly: true };
  const secret = { type: 'string', writeOnly: true };
  const pet = { type: 'object', properties: { id, secret, name: { type: 'string' } } };
  const value = { id: 1, secret: 's', name: 'Rex' };

  it('show no property that is left out, at every depth they are written at', () => {
    const schema = {
      type: 'object',
      properties: { pet: { ...pet, examples: [value, 'text', null] } },
      examples: [{ pet: value, extra: value }],
    };
    expect(omit(schema)).toMatchObject({
      properties: { pet: { examples: [{ secret: 's', name: 'Rex' }, 'text', null] } },
      // Nothing says what `extra` is
      examples: [{ pet: { secret: 's', name: 'Rex' }, extra: value }],
    });
    expect(omit(schema, 'writeOnly').examples).toEqual([{ pet: { id: 1, name: 'Rex' }, extra: value }]);
    // The schema it is given is not changed
    expect(schema.examples[0].pet).toBe(value);
  });

  it.each([
    ['the items of a list', { type: 'array', items: pet }, [value], [{ name: 'Rex' }]],
    ['the items of a tuple', { type: 'array', prefixItems: [{}, pet] }, [1, value], [1, { name: 'Rex' }]],
    ['the values of a map', { type: 'object', additionalProperties: pet }, { a: value }, { a: { name: 'Rex' } }],
    ['a member of allOf', { allOf: [{ type: 'object' }, pet] }, value, { name: 'Rex' }],
    ['a variant of anyOf', { anyOf: [{ type: 'string' }, pet] }, value, { name: 'Rex' }],
    ['a variant of oneOf, in a list', { type: 'array', items: { oneOf: [true, pet] } }, [value], [{ name: 'Rex' }]],
    ['two variants, one without the marks', { anyOf: [pet, { properties: { id: {}, secret: {} } }] }, value, value],
  ])('reads %s', (_label, schema: object, example, expected) => {
    expect(omit(omit({ ...schema, examples: [example] }), 'writeOnly').examples).toEqual([expected]);
  });

  it('keep an own __proto__ key and stay as they are without a marked property', () => {
    const example = JSON.parse('{"id":1,"__proto__":{"id":2}}');
    const [kept] = omit({ ...pet, examples: [example] }).examples;
    expect(JSON.stringify(kept)).toBe('{"__proto__":{"id":2}}');

    const plain = { type: 'object', properties: { name: {} }, examples: [value] };
    expect(omit(plain)).toBe(plain);
  });

  it('are left out when they take too long to read, and only they', () => {
    // Every order of `a` and `b` leads to other schemas (see marked-values.spec.ts)
    const states: any[] = Array.from({ length: 40 }, () => ({ type: 'object', properties: { id } }));
    states.forEach((state, index) => {
      const next = states[index + 1] ?? {};
      state.properties.b = index === 0 ? state : next;
      state.properties.a = index === 0 ? { allOf: [state, next] } : next;
    });
    const loop: any = { id: 1 };
    loop.a = loop.b = loop;

    const schema = { ...pet, properties: { ...pet.properties, state: { ...states[0], examples: [loop] } }, examples: [value] };
    const omitted = omit(schema);
    expect(omitted.examples).toEqual([{ secret: 's', name: 'Rex' }]);
    expect(omitted.properties.state).not.toHaveProperty('examples');
    expect(Object.keys(omitted.properties.state.properties)).toEqual(['b', 'a']);
  });
});
