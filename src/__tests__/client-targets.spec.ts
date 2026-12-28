/**
 * Tests for client compatibility targets — per-client schema dialect transforms
 */

import {
  applyClientTarget,
  inlineLocalRefs,
  ensureArrayItems,
  collapseRootCompositions,
  collapseNestedUnions,
  demoteFormats,
  enforceClosedObjects,
  requireAllProperties,
} from '../client-targets';
import { SchemaError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { toSdkTool } from '../sdk';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('inlineLocalRefs', () => {
  it('resolves $defs pointers and strips the definition blocks', () => {
    const schema: any = {
      type: 'object',
      properties: { user: { $ref: '#/$defs/User' } },
      $defs: { User: { type: 'object', properties: { name: { type: 'string' } } } },
    };
    const result = inlineLocalRefs(schema) as any;

    expect(result.properties.user.type).toBe('object');
    expect(result.properties.user.properties.name.type).toBe('string');
    expect(result.$defs).toBeUndefined();
  });

  it('resolves legacy definitions pointers and JSON-pointer escapes', () => {
    const schema: any = {
      properties: {
        a: { $ref: '#/definitions/weird~1name' },
      },
      definitions: { 'weird/name': { type: 'integer' } },
    };
    const result = inlineLocalRefs(schema) as any;

    expect(result.properties.a.type).toBe('integer');
    expect(result.definitions).toBeUndefined();
  });

  it('replaces circular refs with a permissive note', () => {
    const schema: any = {
      properties: { node: { $ref: '#/$defs/Node' } },
      $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } },
    };
    const result = inlineLocalRefs(schema) as any;

    expect(result.properties.node.type).toBe('object');
    expect(result.properties.node.properties.next.description).toContain('Circular');
  });

  it('replaces unresolvable refs with a note', () => {
    const schema: any = { properties: { x: { $ref: '#/$defs/Missing' } } };
    const result = inlineLocalRefs(schema) as any;

    expect(result.properties.x.description).toContain('Unresolvable');
  });

  it('walks refs inside items, compositions, and maps', () => {
    const schema: any = {
      $defs: { S: { type: 'string' } },
      properties: {
        list: { type: 'array', items: { $ref: '#/$defs/S' } },
        union: { oneOf: [{ $ref: '#/$defs/S' }] },
        patterned: { patternProperties: { '^x-': { $ref: '#/$defs/S' } } },
      },
    };
    const result = inlineLocalRefs(schema) as any;

    expect(result.properties.list.items.type).toBe('string');
    expect(result.properties.union.oneOf[0].type).toBe('string');
    expect(result.properties.patterned.patternProperties['^x-'].type).toBe('string');
  });
});

describe('ensureArrayItems', () => {
  it('adds permissive items to arrays lacking them', () => {
    const result = ensureArrayItems({ type: 'array' } as any) as any;

    expect(result.items).toEqual({});
  });

  it('handles type unions containing array and leaves existing items alone', () => {
    const union = ensureArrayItems({ type: ['array', 'null'] } as any) as any;
    expect(union.items).toEqual({});

    const typed = ensureArrayItems({ type: 'array', items: { type: 'string' } } as any) as any;
    expect(typed.items).toEqual({ type: 'string' });
  });

  it('walks nested arrays', () => {
    const result = ensureArrayItems({
      type: 'object',
      properties: { tags: { type: 'array' } },
    } as any) as any;

    expect(result.properties.tags.items).toEqual({});
  });
});

describe('collapseRootCompositions', () => {
  it('merges root allOf members', () => {
    const result = collapseRootCompositions({
      allOf: [
        { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
        { properties: { b: { type: 'integer' } }, required: ['b'], description: 'from member' },
      ],
      title: 'Own title',
    } as any) as any;

    expect(Object.keys(result.properties).sort()).toEqual(['a', 'b']);
    expect(result.required.sort()).toEqual(['a', 'b']);
    expect(result.title).toBe('Own title');
    expect(result.allOf).toBeUndefined();
  });

  it('keeps together the keywords of an allOf member that are read with one another', () => {
    const merged = (...allOf: object[]) => collapseRootCompositions({ allOf } as any);
    const [one, two, three] = [{ minimum: 1 }, { minimum: 2 }, { minimum: 3 }];

    expect(merged({ if: one, then: two, else: three }, { if: two, then: three })).toEqual({ if: two, then: three });
    expect(merged({ if: one, else: three }, { title: 'a' })).toEqual({ if: one, else: three, title: 'a' });
    // Without an `if` beside it, a `then` says nothing
    expect(merged({ if: one, else: three }, { then: two })).toEqual({ if: one, else: three });
    expect(merged({ contains: one, minContains: 2, maxContains: 3 }, { contains: two })).toEqual({ contains: two });
    expect(merged({ maxContains: 1, title: 'a' }, { contains: two })).toEqual({ contains: two, title: 'a' });
    expect(merged({ prefixItems: [one, two], items: false }, { prefixItems: [one] })).toEqual({ prefixItems: [one] });
    expect(merged({ prefixItems: [one], items: false }, { minItems: 1 })).toEqual({ prefixItems: [one], items: false, minItems: 1 });
    expect(merged({ patternProperties: { '^a': one }, additionalProperties: false }, { patternProperties: { '^b': two } })).toEqual({
      patternProperties: { '^b': two },
    });
    expect(merged({ dependentSchemas: { a: one }, unevaluatedProperties: false }, { dependentSchemas: { a: two } })).toEqual({
      dependentSchemas: { a: two },
    });
    expect(merged({ contains: one, unevaluatedItems: false }, { contains: two, unevaluatedItems: false })).toEqual({
      contains: two,
      unevaluatedItems: false,
    });
  });

  it('unwraps the nullable anyOf wrapper with a note', () => {
    const result = collapseRootCompositions({
      anyOf: [{ type: 'string', maxLength: 5 }, { type: 'null' }],
      description: 'A name.',
    } as any) as any;

    expect(result.type).toBe('string');
    expect(result.maxLength).toBe(5);
    expect(result.description).toBe('A name. May be null.');
    expect(result.anyOf).toBeUndefined();
  });

  it('collapses root oneOf into a documented permissive node with x-variants', () => {
    const result = collapseRootCompositions({
      oneOf: [
        { title: 'Success', type: 'object' },
        { description: 'Error payload', type: 'object' },
        { type: 'string' },
        { minimum: 1 },
      ],
    } as any) as any;

    expect(result.oneOf).toBeUndefined();
    expect(result['x-variants']).toHaveLength(4);
    expect(result.description).toContain('Accepts one of 4 variants');
    expect(result.description).toContain('Success');
    expect(result.description).toContain('Error payload');
    expect(result.description).toContain('type string');
    expect(result.description).toContain('variant 4');
  });

  it('collapses root anyOf (non-nullable-wrapper) the same way', () => {
    const result = collapseRootCompositions({
      anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'boolean' }],
      description: 'Pick.',
    } as any) as any;

    expect(result['x-variants']).toHaveLength(3);
    expect(result.description).toContain('Pick.');
  });

  it('leaves plain objects untouched', () => {
    const schema: any = { type: 'object', properties: { a: { type: 'string' } } };

    expect(collapseRootCompositions(schema)).toEqual(schema);
  });
});

describe('collapseNestedUnions', () => {
  it('unwraps nullable wrappers at any depth', () => {
    const result = collapseNestedUnions({
      type: 'object',
      properties: {
        name: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'A name.' },
      },
    } as any) as any;

    expect(result.properties.name.type).toBe('string');
    expect(result.properties.name.description).toBe('A name. May be null.');
  });

  it('keeps the first variant of nested unions and documents the omitted rest', () => {
    const result = collapseNestedUnions({
      type: 'object',
      properties: {
        contact: {
          oneOf: [
            { type: 'object', properties: { email: { type: 'string' } }, title: 'Email' },
            { type: 'object', properties: { phone: { type: 'string' } }, title: 'Phone' },
          ],
        },
      },
    } as any) as any;

    const contact = result.properties.contact;
    expect(contact.oneOf).toBeUndefined();
    expect(contact.properties.email).toBeDefined();
    expect(contact.description).toContain('1 alternative schema variant(s) omitted');
    expect(contact.description).toContain('Phone');
  });

  it('collapses single-member unions without a note', () => {
    const result = collapseNestedUnions({
      properties: { only: { anyOf: [{ type: 'string' }] } },
    } as any) as any;

    expect(result.properties.only.type).toBe('string');
    expect(result.properties.only.description).toBeUndefined();
  });

  it('collapses type arrays keeping the first non-null type', () => {
    const result = collapseNestedUnions({
      type: 'object',
      properties: {
        maybe: { type: ['string', 'null'], description: 'A value.' },
        multi: { type: ['string', 'integer', 'null'] },
        onlyNull: { type: ['null'] },
      },
    } as any) as any;

    expect(result.properties.maybe.type).toBe('string');
    expect(result.properties.maybe.description).toBe('A value. May be null.');
    expect(result.properties.multi.type).toBe('string');
    expect(result.properties.multi.description).toContain('Alternative types accepted: integer.');
    expect(result.properties.multi.description).toContain('May be null.');
    expect(result.properties.onlyNull.type).toBe('null');
  });

  it('merges nested allOf', () => {
    const result = collapseNestedUnions({
      properties: {
        merged: {
          allOf: [{ properties: { a: { type: 'string' } } }, { properties: { b: { type: 'integer' } } }],
        },
      },
    } as any) as any;

    expect(Object.keys(result.properties.merged.properties).sort()).toEqual(['a', 'b']);
  });
});

describe('demoteFormats', () => {
  it('demotes unsupported formats into descriptions and keeps date-time', () => {
    const result = demoteFormats({
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid', description: 'The id.' },
        at: { type: 'string', format: 'date-time' },
      },
    } as any) as any;

    expect(result.properties.id.format).toBeUndefined();
    expect(result.properties.id.description).toBe('The id. (format: uuid)');
    expect(result.properties.at.format).toBe('date-time');
  });

  it('adds a description when none exists', () => {
    const result = demoteFormats({ type: 'string', format: 'email' } as any) as any;

    expect(result.description).toBe('(format: email)');
  });
});

describe('enforceClosedObjects', () => {
  it('closes open objects at every level', () => {
    const result = enforceClosedObjects({
      type: 'object',
      properties: {
        nested: { type: 'object', properties: { x: { type: 'string' } } },
        open: { type: 'object', additionalProperties: true },
        typedMap: { type: 'object', additionalProperties: { type: 'string' } },
        alreadyClosed: { type: 'object', additionalProperties: false },
        untyped: { properties: { y: { type: 'string' } } },
      },
    } as any) as any;

    expect(result.additionalProperties).toBe(false);
    expect(result.properties.nested.additionalProperties).toBe(false);
    expect(result.properties.open.additionalProperties).toBe(false);
    expect(result.properties.typedMap.additionalProperties).toEqual({ type: 'string' });
    expect(result.properties.alreadyClosed.additionalProperties).toBe(false);
    expect(result.properties.untyped.additionalProperties).toBe(false);
  });
});

describe('applyClientTarget pipelines', () => {
  const unionSchema = (): any => ({
    $defs: { Tag: { type: 'string', format: 'uuid' } },
    type: 'object',
    properties: {
      tags: { type: 'array' },
      ref: { $ref: '#/$defs/Tag' },
      maybe: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    },
  });

  it('strict: inlines refs, fixes arrays, keeps nested unions', () => {
    const result = applyClientTarget(unionSchema(), 'strict') as any;

    expect(result.$defs).toBeUndefined();
    expect(result.properties.ref.type).toBe('string');
    expect(result.properties.tags.items).toEqual({});
    expect(result.properties.maybe.anyOf).toHaveLength(2); // nested unions survive
    expect(result.additionalProperties).toBeUndefined();
  });

  it('claude: same pipeline as strict', () => {
    expect(applyClientTarget(unionSchema(), 'claude')).toEqual(applyClientTarget(unionSchema(), 'strict'));
  });

  it('openai: strict + closed objects', () => {
    const result = applyClientTarget(unionSchema(), 'openai') as any;

    expect(result.additionalProperties).toBe(false);
  });

  it('gemini: strict + nested unions collapsed + formats demoted', () => {
    const result = applyClientTarget(unionSchema(), 'gemini') as any;

    expect(result.properties.maybe.anyOf).toBeUndefined();
    expect(result.properties.maybe.type).toBe('integer');
    expect(result.properties.ref.format).toBeUndefined();
    expect(result.properties.ref.description).toContain('format: uuid');
  });
});

describe('target option in the generator', () => {
  const spec: any = {
    openapi: '3.0.0',
    info: { title: 'Target API', version: '1.0.0' },
    paths: {
      '/items': {
        get: {
          operationId: 'listItems',
          parameters: [
            { name: 'when', in: 'query', schema: { type: 'string', format: 'date', nullable: true } },
          ],
          responses: {
            '200': {
              description: 'OK',
              content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } },
            },
            '404': {
              description: 'Not found',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
    },
  };

  it('applies gemini transforms to generated input and output schemas', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(spec);
    const tool = await generator.generateTool('/items', 'get', { target: 'gemini' });
    const when = (tool.inputSchema as any).properties.when;

    // nullable wrapper collapsed, date format demoted
    expect(when.anyOf).toBeUndefined();
    expect(when.type).toBe('string');
    expect(when.description).toContain('May be null.');
    expect(when.format).toBeUndefined();

    // output root oneOf (two status codes) collapsed to the first variant —
    // Gemini never receives x-variants metadata
    const output = tool.outputSchema as any;
    expect(output.oneOf).toBeUndefined();
    expect(output['x-variants']).toBeUndefined();
    expect(output.type).toBe('array');
    expect(output.description).toContain('alternative schema variant');
  });

  it('leaves schemas untouched without a target', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(spec);
    const tool = await generator.generateTool('/items', 'get');
    const when = (tool.inputSchema as any).properties.when;

    // exact untransformed shape: nullable type union with format intact
    expect(when).toEqual({
      type: ['string', 'null'],
      format: 'date',
      'x-parameter-location': 'query',
    });
    expect((tool.outputSchema as any).anyOf).toHaveLength(2);
  });
});

describe('edge coverage', () => {
  it('walks tuple-style items arrays in generic transforms', () => {
    const result = demoteFormats({
      type: 'array',
      items: [{ type: 'string', format: 'uuid' }, { type: 'number' }],
    } as any) as any;

    expect(result.items[0].format).toBeUndefined();
    expect(result.items[0].description).toContain('format: uuid');
    expect(result.items[1]).toEqual({ type: 'number' });
  });

  it('inlines refs inside tuple-style items arrays', () => {
    const result = inlineLocalRefs({
      $defs: { S: { type: 'string' } },
      type: 'array',
      items: [{ $ref: '#/$defs/S' }],
    } as any) as any;

    expect(result.items[0].type).toBe('string');
  });

  it('merges allOf members with the node own properties and required', () => {
    const result = collapseRootCompositions({
      allOf: [{ properties: { fromMember: { type: 'string' } }, required: ['fromMember'] }],
      properties: { own: { type: 'integer' } },
      required: ['own'],
    } as any) as any;

    expect(Object.keys(result.properties).sort()).toEqual(['fromMember', 'own']);
    expect(result.required.sort()).toEqual(['fromMember', 'own']);
  });

  it('does not treat two-member unions without null as nullable wrappers', () => {
    const result = collapseRootCompositions({
      anyOf: [{ type: 'string' }, { type: 'integer' }],
    } as any) as any;

    expect(result['x-variants']).toHaveLength(2);
  });

  it('does not treat boolean-member unions as nullable wrappers', () => {
    const result = collapseRootCompositions({
      anyOf: [true, { type: 'null' }],
    } as any) as any;

    expect(result['x-variants']).toHaveLength(2);
  });

  it('unwraps nullable wrappers without a description', () => {
    const result = collapseRootCompositions({
      anyOf: [{ type: 'string' }, { type: 'null' }],
    } as any) as any;

    expect(result.type).toBe('string');
    expect(result.description).toBe('May be null.');
  });

  it('appends the omitted-variants note to an existing union description', () => {
    const result = collapseNestedUnions({
      properties: {
        u: { oneOf: [{ type: 'string' }, { type: 'integer' }], description: 'Pick one.' },
      },
    } as any) as any;

    expect(result.properties.u.description).toContain('Pick one.');
    expect(result.properties.u.description).toContain('1 alternative schema variant(s) omitted');
  });
});

describe('external refs, enum nullability, gemini metadata, numeric formats', () => {
  it('removes non-local $refs with a note, keeping siblings', () => {
    const result = inlineLocalRefs({
      properties: {
        remote: { $ref: 'https://example.com/schemas/User.json', description: 'site doc' },
        relative: { $ref: './common.yaml#/User' },
      },
    } as any) as any;

    expect(result.properties.remote.$ref).toBeUndefined();
    expect(result.properties.remote.description).toBe('site doc');
    expect(result.properties.relative.$ref).toBeUndefined();
    expect(result.properties.relative.description).toContain('External $ref');
  });

  it('resolves local refs inside the siblings of a removed external $ref', () => {
    const result = inlineLocalRefs({
      $defs: { Inner: { type: 'string' } },
      properties: {
        combo: {
          $ref: 'https://example.com/base.json',
          properties: { local: { $ref: '#/$defs/Inner' } },
        },
      },
    } as any) as any;

    expect(result.properties.combo.$ref).toBeUndefined();
    expect(result.properties.combo.properties.local).toEqual({ type: 'string' });
    expect(result.$defs).toBeUndefined();
  });

  it('extends enums with null in the openai nullable rewrite and skips const', () => {
    const result = requireAllProperties({
      type: 'object',
      properties: {
        pick: { type: 'string', enum: ['a', 'b'] },
        pinned: { type: 'string', const: 'fixed' },
        bare: { enum: [1, 2] },
      },
      required: [],
    } as any) as any;

    expect(result.properties.pick.type).toEqual(['string', 'null']);
    expect(result.properties.pick.enum).toEqual(['a', 'b', null]);
    expect(result.properties.pinned).toEqual({ type: 'string', const: 'fixed' }); // untouched
    expect(result.properties.bare.enum).toEqual([1, 2, null]);
    expect(result.required.sort()).toEqual(['bare', 'pick', 'pinned']);
  });

  it('gemini collapses root unions without emitting x-variants', () => {
    const result = applyClientTarget(
      { oneOf: [{ type: 'string', title: 'S' }, { type: 'integer', title: 'I' }] } as any,
      'gemini',
    ) as any;

    expect(result['x-variants']).toBeUndefined();
    expect(result.oneOf).toBeUndefined();
    expect(result.type).toBe('string');
    expect(result.description).toContain('I');
  });

  it('keeps numeric formats on numeric nodes and demotes them elsewhere', () => {
    const result = demoteFormats({
      type: 'object',
      properties: {
        count: { type: 'integer', format: 'int32' },
        big: { type: ['integer', 'null'], format: 'int64' },
        ratio: { type: 'number', format: 'double' },
        maybeRatio: { type: ['number', 'null'], format: 'float' },
        odd: { type: 'string', format: 'int64' },
      },
    } as any) as any;

    expect(result.properties.count.format).toBe('int32');
    expect(result.properties.big.format).toBe('int64');
    expect(result.properties.ratio.format).toBe('double');
    expect(result.properties.maybeRatio.format).toBe('float');
    expect(result.properties.odd.format).toBeUndefined();
    expect(result.properties.odd.description).toContain('format: int64');
  });
});

describe('nested compositions and strict-mode rewrites', () => {
  it('mergeAllOf recursively merges nested allOf members without leaking composition keys', () => {
    const result = collapseRootCompositions({
      allOf: [
        { allOf: [{ type: 'object', properties: { a: { type: 'string' } } }] },
        { type: 'object', properties: { b: { type: 'integer' } } },
      ],
    } as any) as any;

    expect(result.allOf).toBeUndefined();
    expect(Object.keys(result.properties).sort()).toEqual(['a', 'b']);
  });

  it('collapseRootCompositions re-enters when an allOf member contributes a union', () => {
    const result = collapseRootCompositions({
      allOf: [{ oneOf: [{ type: 'string' }, { type: 'integer' }] }, { description: 'combo' }],
    } as any) as any;

    expect(result.allOf).toBeUndefined();
    expect(result.oneOf).toBeUndefined();
    expect(result['x-variants']).toHaveLength(2);
  });

  it('collapseNestedUnions reaches a fixpoint on unions exposed by unwrapping', () => {
    const result = collapseNestedUnions({
      anyOf: [{ anyOf: [{ type: 'string' }, { type: 'integer' }] }, { type: 'null' }],
    } as any) as any;

    expect(result.anyOf).toBeUndefined();
    expect(result.oneOf).toBeUndefined();
    expect(result.type).toBe('string');
    expect(result.description).toContain('May be null.');
    expect(result.description).toContain('alternative schema variant');
  });

  it('inlineLocalRefs keeps $ref sibling keywords, siblings winning', () => {
    const result = inlineLocalRefs({
      $defs: { S: { type: 'string', description: 'from def' } },
      properties: {
        described: { $ref: '#/$defs/S', description: 'from site' },
        missing: { $ref: '#/$defs/Nope', title: 'Kept' },
      },
    } as any) as any;

    expect(result.properties.described.type).toBe('string');
    expect(result.properties.described.description).toBe('from site');
    expect(result.properties.missing.title).toBe('Kept');
  });

  it('enforceClosedObjects closes nullable object type arrays', () => {
    const result = enforceClosedObjects({
      type: ['object', 'null'],
      properties: { a: { type: 'string' } },
    } as any) as any;

    expect(result.additionalProperties).toBe(false);
  });

  it('requireAllProperties makes optionals required-but-nullable (openai strict)', () => {
    const result = requireAllProperties({
      type: 'object',
      properties: {
        must: { type: 'string' },
        maybe: { type: 'string' },
        multi: { type: ['string', 'integer'] },
        already: { type: ['string', 'null'] },
        untyped: {},
      },
      required: ['must'],
    } as any) as any;

    expect(result.required.sort()).toEqual(['already', 'maybe', 'multi', 'must', 'untyped']);
    expect(result.properties.must.type).toBe('string'); // originally required: untouched
    expect(result.properties.maybe.type).toEqual(['string', 'null']);
    expect(result.properties.multi.type).toEqual(['string', 'integer', 'null']);
    expect(result.properties.already.type).toEqual(['string', 'null']);
    expect(result.properties.untyped).toEqual({});
  });

  it('openai target output passes strict-mode requirements end to end', async () => {
    const spec: any = {
      openapi: '3.0.0',
      info: { title: 'Strict API', version: '1.0.0' },
      paths: {
        '/search': {
          get: {
            operationId: 'search',
            parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }], // optional
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(spec);
    const tool = await generator.generateTool('/search', 'get', { target: 'openai' });
    const input = tool.inputSchema as any;

    expect(input.additionalProperties).toBe(false);
    expect(input.required).toEqual(['q']);
    expect(input.properties.q.type).toEqual(['string', 'null']);
  });
});

describe('inlineLocalRefs stays bounded (issue #50)', () => {
  const { SchemaError } = require('../errors');

  /** `levels` definitions, each referencing the next twice: 2^levels copies once inlined */
  const sharedDefs = (levels: number): any => {
    const $defs: Record<string, unknown> = {};
    for (let i = 0; i < levels; i++) {
      const next = { $ref: `#/$defs/A${i + 1}` };
      $defs[`A${i}`] = { type: 'object', properties: { x: next, y: next } };
    }
    $defs[`A${levels}`] = { type: 'string', enum: ['a', 'b'] };
    return { $defs, type: 'object', properties: { root: { $ref: '#/$defs/A0' } } };
  };

  it('inlines a definition once per $ref, its values copied, so occurrences share nothing', () => {
    const result: any = inlineLocalRefs(sharedDefs(1));

    const { x, y } = result.properties.root.properties;
    expect(x).toEqual({ type: 'string', enum: ['a', 'b'] });
    expect(x).not.toBe(y);
    expect(x.enum).not.toBe(y.enum);
  });

  it('counts every JSON value of the inlined schema against maxNodes', () => {
    // root: object, `type`, `properties` (3); `root`: object, `type`, `properties` (3);
    // `x` and `y`: object, `type`, `enum` array, two strings (5 each)
    expect(inlineLocalRefs(sharedDefs(1), { maxNodes: 16 })).toBeDefined();
    expect(() => inlineLocalRefs(sharedDefs(1), { maxNodes: 15 })).toThrow(
      new SchemaError(
        'Inlining the local $refs of a schema exceeds the node budget of 15 (maxSchemaNodes): a definition is ' +
          'inlined once per $ref to it, so definitions that reference each other expand into more nodes than allowed.',
      ),
    );
  });

  it('stops definitions that reference each other twice at the budget instead of expanding them', () => {
    // 2^40 copies unbounded; v2.9.2 took 2.6 s for 20 levels
    expect(() => applyClientTarget(sharedDefs(40), 'claude', { maxNodes: 100000 })).toThrow(/node budget of 100000/);
  });

  it('rejects $refs nested more than 1000 levels deep — $ref hops included', () => {
    /** Property `p` (one level down) followed by `hops` $refs in a row: the target nests `hops + 1` deep */
    const refs = (hops: number): any => {
      const $defs: Record<string, unknown> = {};
      for (let i = 0; i < hops - 1; i++) $defs[`A${i}`] = { $ref: `#/$defs/A${i + 1}` };
      $defs[`A${hops - 1}`] = { type: 'string' };
      return { $defs, type: 'object', properties: { p: { $ref: '#/$defs/A0' } } };
    };

    expect((inlineLocalRefs(refs(999)) as any).properties.p).toEqual({ type: 'string' });
    expect(() => inlineLocalRefs(refs(1000))).toThrow(
      'Inlining the local $refs of a schema nests it more than 1000 levels deep.',
    );
  });

  it('charges only what the result keeps when $ref siblings overwrite keywords of the definition', () => {
    const big = Array.from({ length: 30 }, (_, i) => `v${i}`);
    const schema: any = {
      $defs: { E: { type: 'string', enum: big } },
      type: 'object',
      properties: { a: { $ref: '#/$defs/E', enum: ['x'] }, b: { $ref: '#/$defs/E', enum: ['y'] } },
    };

    // The root (3), then `a` and `b`: object, `type`, `enum` and its one string (4 each)
    const result: any = inlineLocalRefs(schema, { maxNodes: 11 });
    expect(JSON.stringify(result.properties)).toBe(
      '{"a":{"type":"string","enum":["x"]},"b":{"type":"string","enum":["y"]}}',
    );
    expect(() => inlineLocalRefs(schema, { maxNodes: 10 })).toThrow(/node budget of 10 /);
  });

  it('applies the siblings of chained $refs outermost-last, as before, charging none of what they overwrite', () => {
    const schema: any = {
      $defs: {
        A: { $ref: '#/$defs/B', description: 'inner', title: 'A' },
        B: { type: 'string', description: 'B', enum: Array.from({ length: 30 }, (_, i) => i) },
        Loop: { $ref: '#/$defs/Loop', title: 'loop' },
      },
      type: 'object',
      properties: { p: { $ref: '#/$defs/A', description: 'outer', enum: ['x'] }, q: { $ref: '#/$defs/Loop', title: 'q' } },
    };

    // The root (3); `p`: object, `type`, `description`, `enum` and its string, `title` (6);
    // `q`: the circular note's object, `description`, and `title` (3)
    const result: any = inlineLocalRefs(schema, { maxNodes: 12 });
    expect(result.properties.p).toEqual({ type: 'string', description: 'outer', enum: ['x'], title: 'A' });
    expect(Object.keys(result.properties.p)).toEqual(['type', 'description', 'enum', 'title']);
    expect(result.properties.q).toEqual({ description: '[Circular $ref removed for client compatibility]', title: 'q' });
  });

  it('counts each hole of a schema list, as the null it serializes as', () => {
    // The root, `allOf`, its hole, and its member with `type`
    // eslint-disable-next-line no-sparse-arrays
    const schema: any = { allOf: [, { type: 'string' }] };
    expect(() => inlineLocalRefs(schema, { maxNodes: 5 })).not.toThrow();
    expect(() => inlineLocalRefs(schema, { maxNodes: 4 })).toThrow(/node budget of 4 /);
    // An array longer than the budget left is rejected before it is walked
    expect(() => inlineLocalRefs({ allOf: new Array(1e9) } as any, { maxNodes: 1000 })).toThrow(/node budget of 1000 /);
  });

  it('copies boolean schemas and tuple-of-tuples items as values', () => {
    const tuple = [{ type: 'string' }];
    const result: any = inlineLocalRefs({ type: 'object', properties: { a: true }, items: [tuple] } as any);

    expect(result.properties.a).toBe(true);
    expect(result.items[0]).toEqual(tuple);
    expect(result.items[0]).not.toBe(tuple);
  });
});

describe('schemas that are shared, contain themselves, or are nested deeply', () => {
  const nested = (levels: number, keyword: string): any => {
    let schema: any = { type: 'string' };
    for (let level = 0; level < levels; level++) schema = { [keyword]: [schema] };
    return schema;
  };

  it.each(['anyOf', 'allOf', 'prefixItems'])('inlines `%s` nested up to 1000 levels', (keyword) => {
    expect(inlineLocalRefs(nested(1000, keyword))).toEqual(nested(1000, keyword));
    expect(() => inlineLocalRefs(nested(1001, keyword))).toThrow(
      new SchemaError('Inlining the local $refs of a schema nests it more than 1000 levels deep.'),
    );
  });

  it('transforms a schema that several share once, and shares the result', () => {
    const shared = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } };
    const schema = { type: 'object', properties: { a: shared, b: shared }, required: ['a', 'b'] } as any;
    for (const transform of [ensureArrayItems, collapseNestedUnions, demoteFormats, enforceClosedObjects, requireAllProperties]) {
      const { a, b } = (transform(schema) as any).properties;
      expect(a).toBe(b);
      expect(a).not.toBe(shared);
    }
    // Also the form that accepts null too
    const { a, b } = (requireAllProperties({ ...schema, required: [] }) as any).properties;
    expect([a.type, a === b]).toEqual([['object', 'null'], true]);
  });

  it('transforms a schema that contains itself', () => {
    const node: any = { type: 'object', properties: { size: { type: 'string', format: 'uuid' } }, required: ['next'] };
    node.properties.next = node;
    for (const transform of [ensureArrayItems, collapseNestedUnions, demoteFormats, enforceClosedObjects, requireAllProperties]) {
      const result = transform(node) as any;
      expect(result.properties.next).toBe(result);
    }
  });

  it('leaves out a union whose kept variant is the union itself', () => {
    const nullable: any = { title: 'Nullable' };
    nullable.anyOf = [nullable, { type: 'null' }];
    const first: any = { title: 'First' };
    first.oneOf = [first, { type: 'string' }];
    for (const union of [nullable, first]) {
      const { items } = collapseNestedUnions({ items: union } as any) as any;
      expect(items.title).toBe(union.title);
      expect(Object.keys(items)).not.toEqual(expect.arrayContaining([expect.stringMatching(/Of$/)]));
    }
  });

  it('merges a member of `allOf` once, however often it is there', () => {
    const base: any = { title: 'Base', properties: { id: { type: 'string' } }, required: ['id'] };
    const node: any = { allOf: [base, { allOf: [base], properties: { name: {} } }, true], description: 'All' };
    base.allOf = [node];
    expect(collapseRootCompositions(node)).toEqual({
      title: 'Base',
      description: 'All',
      properties: { id: { type: 'string' }, name: {} },
      required: ['id'],
    });
    // One that is no list is kept
    expect(collapseRootCompositions({ allOf: [{ allOf: 'none', type: 'object' }] } as any)).toEqual({ allOf: 'none', type: 'object' });
  });

  it('refers to own names only', () => {
    const { p } = (inlineLocalRefs({ properties: { p: { $ref: '#/properties/constructor' } } } as any) as any).properties;
    expect(p).toEqual({ description: '[Unresolvable $ref #/properties/constructor removed for client compatibility]' });
  });
});

describe('the text of a schema for a client target', () => {
  const text = 'x'.repeat(399_000);

  it('describes variants by their type once the note repeats a million characters', () => {
    const variants = [{ type: 'object', description: text }, { description: text }, { type: 'object', title: text }, { title: text }, { type: 'string' }];
    const { description } = collapseRootCompositions({ oneOf: variants } as any) as any;
    expect(description).toBe(`Accepts one of 5 variants: ${text}; ${text}; type object; variant 4; type string.`);

    const { items } = collapseNestedUnions({ items: { description: 'One.', oneOf: [{ type: 'null' }, ...variants] } } as any) as any;
    expect(items.description).toContain(`${text}; ${text}; type object; variant 4; type string`);
  });

  it('counts the texts it inlines, for each $ref to them', () => {
    const $defs = { note: { description: text } };
    const schema = (count: number) => ({ $defs, anyOf: Array.from({ length: count }, () => ({ $ref: '#/$defs/note' })) }) as any;
    expect((inlineLocalRefs(schema(25), { maxNodes: 100 }) as any).anyOf).toHaveLength(25);
    expect(() => inlineLocalRefs(schema(26), { maxNodes: 100 })).toThrow(
      /^Inlining the local \$refs of a schema gives it more than 10000000 characters of text, /,
    );
    expect((inlineLocalRefs(schema(26), { maxNodes: Infinity }) as any).anyOf).toHaveLength(26);
  });

  it('counts the names of keywords, in the definition and beside the $ref', () => {
    const named = { [`x-${text}`]: 1 };
    for (const [note, use] of [
      [named, {}],
      [{}, named],
    ]) {
      const schema = { $defs: { note }, anyOf: Array.from({ length: 26 }, () => ({ ...use, $ref: '#/$defs/note' })) } as any;
      expect(() => inlineLocalRefs(schema, { maxNodes: 100 })).toThrow(/characters of text/);
    }
  });

  it('has a budget of a million nodes when none is given', () => {
    const $defs = { list: { enum: Array.from({ length: 1000 }, (_, index) => index) } };
    const schema = { $defs, prefixItems: Array.from({ length: 1000 }, () => ({ $ref: '#/$defs/list' })) } as any;
    for (const maxNodes of [undefined, NaN]) {
      expect(() => applyClientTarget(schema, 'claude', { maxNodes })).toThrow(/node budget of 1000000 /);
    }
    expect((applyClientTarget(schema, 'claude', { maxNodes: Infinity }) as any).prefixItems).toHaveLength(1000);
  });
});

describe('schemas no value satisfies ({ not: {} }, a false in the document)', () => {
  const NEVER = { not: {} };

  it('requireAllProperties leaves an optional one out of a closed object, keeping the others required', () => {
    const result: any = requireAllProperties({
      type: 'object',
      properties: { gone: { ...NEVER, description: 'd' }, alsoGone: { not: true }, name: { type: 'string' } },
      additionalProperties: false,
    } as any);
    expect(result.properties).toEqual({ name: { type: ['string', 'null'] } });
    expect(result.required).toEqual(['name']);
  });

  it('requireAllProperties keeps an optional one optional where leaving it out would allow it', () => {
    for (const extra of [{}, { additionalProperties: { type: 'string' } }, { additionalProperties: false, patternProperties: { '^g': {} } }]) {
      const result: any = requireAllProperties({
        type: 'object',
        properties: { gone: NEVER, name: { type: 'string' } },
        ...extra,
      } as any);
      expect(result.properties.gone).toEqual(NEVER);
      expect(result.required).toEqual(['name']);
    }
  });

  it('requireAllProperties keeps a required one required: the document allows no such object', () => {
    const result: any = requireAllProperties({
      type: 'object',
      properties: { gone: NEVER, name: { type: 'string' } },
      required: ['gone'],
      additionalProperties: false,
    } as any);
    expect(result.properties.gone).toEqual(NEVER);
    expect(result.required).toEqual(['gone', 'name']);
  });

  it('collapseNestedUnions keeps the first variant that accepts a value and leaves the others out of the note', () => {
    const result: any = collapseNestedUnions({
      type: 'object',
      properties: {
        pick: { anyOf: [NEVER, { type: 'string' }, { not: true }, { type: 'integer' }] },
        only: { oneOf: [NEVER, { type: 'boolean' }] },
        none: { anyOf: [NEVER, { not: true }] },
      },
    } as any);
    expect(result.properties.pick).toEqual({
      type: 'string',
      description: '1 alternative schema variant(s) omitted for client compatibility: type integer.',
    });
    expect(result.properties.only).toEqual({ type: 'boolean' });
    // Every variant accepts nothing: the first is kept
    expect(result.properties.none).toEqual(NEVER);
  });

  it('collapseNestedUnions keeps null from a nullable wrapper whose other member accepts nothing, in either order', () => {
    // `anyOf: [false, { type: 'null' }]` (or OpenAPI 3.0's `not: {}` with `nullable: true`) accepts exactly `null`;
    // unwrapping to the never member would reject `null` too
    const result: any = collapseNestedUnions({
      type: 'object',
      properties: {
        first: { anyOf: [NEVER, { type: 'null' }], description: 'd' },
        last: { anyOf: [{ type: 'null' }, { not: true }] },
        one: { oneOf: [NEVER, { type: 'null' }] },
        // `not: {}` beside the type list: the schema itself accepts nothing, and still does
        list: { type: ['string', 'null'], not: {} },
        // an ordinary nullable wrapper still unwraps
        plain: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    } as any);
    expect(result.properties).toEqual({
      first: { type: 'null', description: 'd' },
      last: { type: 'null' },
      one: { type: 'null' },
      list: { type: 'string', not: {}, description: 'May be null.' },
      plain: { type: 'string', description: 'May be null.' },
    });
  });

  it('collapseRootCompositions does not unwrap a root nullable wrapper whose other member accepts nothing', () => {
    // Left to the root union rule (a permissive node listing its variants) instead of `{ not: {} }`, which rejects null
    const root = { anyOf: [NEVER, { type: 'null' }] } as any;
    for (const target of ['claude', 'strict', 'openai'] as const) {
      expect(applyClientTarget(root, target)).toEqual({
        description: 'Accepts one of 2 variants: variant 1; type null.',
        'x-variants': [NEVER, { type: 'null' }],
      });
    }
    expect(applyClientTarget(root, 'gemini')).toEqual({ type: 'null' });
  });

  it('gives Gemini `type: null` for an OpenAPI 3.0 `not: {}` with `nullable: true`, through the generator', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.0.3',
      info: { title: 'T', version: '1' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/x': {
          get: {
            operationId: 'x',
            parameters: [{ name: 'gone', in: 'query', schema: { not: {}, nullable: true } }],
            responses: { 200: { description: 'ok' } },
          },
        },
      },
    } as any);
    const [tool] = await generator.generateTools({ target: 'gemini' });
    expect((tool.inputSchema.properties as any).gone).toEqual({ type: 'null', 'x-parameter-location': 'query' });
  });

  it('every target passes { not: {} } elsewhere through unchanged', () => {
    const schema = { type: 'object', properties: { list: { type: 'array', items: NEVER } } } as any;
    for (const target of ['claude', 'strict', 'gemini'] as const) {
      expect((applyClientTarget(schema, target) as any).properties.list.items).toEqual(NEVER);
    }
    expect((applyClientTarget(schema, 'openai') as any).properties.list).toEqual({ type: ['array', 'null'], items: NEVER });
  });
});

describe('a union of two responses is not a nullable schema (issue #125)', () => {
  const TARGETS = ['claude', 'openai', 'strict', 'gemini'] as const;
  const problem = { type: 'object', required: ['message'], properties: { message: { type: 'string' } } };
  const pet = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
  const json = (schema: unknown) => ({ description: 'A body', content: { 'application/json': { schema } } });
  const empty = { description: 'Deleted' };

  const generate = async (responses: Record<string, unknown>, target: (typeof TARGETS)[number]) => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.0.3',
      info: { title: 'Pets', version: '1' },
      servers: [{ url: 'https://api.example.com' }],
      paths: { '/pets': { delete: { operationId: 'deletePets', responses } } },
    } as any);
    const [tool] = await generator.generateTools({ target });
    return { tool, output: tool.outputSchema as any, kept: toSdkTool(tool)[1].outputSchema };
  };

  describe.each(TARGETS)('target %s', (target) => {
    it.each([
      ['an error code', { 204: empty, 404: json(problem) }],
      ['an error range', { 204: empty, '4XX': json(problem) }],
      ['a success range and an error range', { '2XX': empty, '5xx': json(problem) }],
      ['an error range listed before the success', { '4XX': json(problem), '2XX': empty }],
      ['an error code, which comes before a range', { 404: json(problem), '2XX': empty }],
      ['a redirect', { 204: empty, 302: json(problem) }],
      ['an error, with a default response', { 204: empty, 404: json(problem), default: json(problem) }],
      ['two errors', { 204: empty, 404: json(problem), 500: json(problem) }],
    ])('gives no schema of %s beside a success without a body', async (_label, responses) => {
      const { tool, output, kept } = await generate(responses, target);

      expect(output.properties).toBeUndefined();
      expect(output.required).toBeUndefined();
      expect(kept).toBeUndefined();
      if (target === 'gemini') {
        // One member can stay: the success, which has no body
        expect(output.type).toBe('null');
        expect([204, '2XX']).toContain(output['x-status-code']);
      } else {
        expect(output.type).toBeUndefined();
        const { responseStatusCodes = [], responseStatusRanges = [] } = tool.metadata;
        expect(output['x-variants'].map((variant: any) => variant['x-status-code']).sort()).toEqual(
          [...responseStatusCodes, ...responseStatusRanges].sort(),
        );
      }
    });

    it.each([
      ['a success without one', { 200: json(pet), 204: empty }, 200],
      ['an error without one', { 200: json(pet), 404: empty }, 200],
      ['a success code without one, when a range has it', { 204: empty, '2XX': json(pet) }, '2XX'],
    ])('keeps the schema of a success with a body beside %s', async (_label, responses, status) => {
      const { output, kept } = await generate(responses, target);

      expect(output).toMatchObject({ type: 'object', required: ['name'], 'x-status-code': status });
      expect(output.description).toBe('Response can be one of multiple status codes May be null.');
      expect(kept).toBe(output);
    });

    it('gives null when a default response, which generation leaves out, is the only one with a body', async () => {
      const { output, kept } = await generate({ 204: empty, default: json(problem) }, target);

      expect(output).toEqual({ type: 'null', description: 'Deleted', 'x-status-code': 204 });
      expect(kept).toBeUndefined();
    });

    it('unwraps one response that can be null, whatever its status', async () => {
      const nullable = { oneOf: [pet], nullable: true };
      for (const [responses, status] of [
        [{ 200: json(nullable) }, 200],
        [{ default: json(nullable) }, 0],
      ] as const) {
        const { output } = await generate(responses, target);
        expect(output).toMatchObject({ 'x-status-code': status, description: expect.stringContaining('May be null.') });
      }
    });
  });

  it('keeps the first success of a union for Gemini, and the first member when there is none', () => {
    const variant = (status: unknown, schema: object) => ({ ...schema, 'x-status-code': status });
    const kept = (...members: unknown[]) => (collapseNestedUnions({ anyOf: members } as any) as any)['x-status-code'];

    expect(kept(variant(404, problem), variant('2XX', pet))).toBe('2XX');
    expect(kept(variant(301, problem), variant('4XX', problem), variant('2XX', pet))).toBe('2XX');
    expect(kept(variant(200, pet), variant(201, pet))).toBe(200);
    // A success no value satisfies is not worth keeping
    expect(kept(variant(200, { not: {} }), variant(201, pet))).toBe(201);
    expect(kept(variant(404, problem), variant(500, problem))).toBe(404);
    expect(kept(true, variant(200, pet))).toBe(200);
  });
});
