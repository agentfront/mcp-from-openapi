/** Where a `#` reference leads by an `$anchor` or `$id` (issue #133); the tools made of it are in schema-references.spec.ts */
import { referenceFollower } from '../base-uri';
import { pointerOf } from '../places';
import { throughReferences } from '../pointer-targets';
import { schemaTargets } from '../schema-resources';

const schemasOf = (schemas: Record<string, unknown>) => ({ openapi: '3.1.0', components: { schemas } });

/** The place each reference of `document` leads to that is read by a name, by the text of the reference */
const targetsOf = (document: object, through?: (value: unknown) => object | undefined) =>
  Object.fromEntries(
    [...schemaTargets(document, referenceFollower(), through)].map(([reference, place]) => [
      (reference as { $ref: string }).$ref,
      pointerOf(place),
    ]),
  );

const size = { $anchor: 'size', type: 'string' };

describe('schemaTargets', () => {
  it('finds an anchor wherever a schema of the document has it', () => {
    const document = schemasOf({
      Order: { properties: { size: { $ref: '#size' }, node: { $ref: '#node' } } },
      Size: { allOf: [size] },
      Node: { $dynamicAnchor: 'node' },
    });
    expect(targetsOf(document)).toEqual({
      '#size': '/components/schemas/Size/allOf/0',
      '#node': '/components/schemas/Node',
    });
  });

  it('starts from the nearest schema with an `$id`', () => {
    const inner = {
      $id: 'inner',
      $defs: { note: { type: 'integer' }, s: size },
      items: [{ $ref: '#/$defs/note' }, { $ref: '#size' }, { $ref: '#' }],
    };
    const gift = { $id: 'https://shop.example/gift', $defs: { note: { type: 'string' } }, properties: { inner } };
    const there = '/components/schemas/Gift/properties/inner';
    expect(targetsOf(schemasOf({ Gift: gift }))).toEqual({
      '#/$defs/note': `${there}/$defs/note`,
      '#size': `${there}/$defs/s`,
      '#': there,
    });
  });

  it('has a pointer go on in what another reference leads to, by a name or from the document (issue #172)', () => {
    const gift = {
      $id: 'gift',
      $defs: { Alias: { $ref: '#/$defs/Note' }, Note: { properties: { id: {} } }, Far: { $ref: '#/components/schemas/Pet' } },
      items: [
        { $ref: '#/$defs/Alias/properties/id' },
        { $ref: '#/$defs/Far/properties/id' },
        { $ref: '#/$defs/Named/properties/id' },
        { $ref: '#/$defs/Other/properties/id' },
      ],
    };
    Object.assign(gift.$defs, { Named: { $ref: '#pet' }, Other: { $ref: 'other.json' }, Pet: { $anchor: 'pet', $ref: '#/$defs/Note' } });
    const document = schemasOf({ Gift: gift, Pet: { properties: { id: {} } } });
    const [direct, there] = [{ '#/$defs/Note': '/$defs/Note', '#pet': '/$defs/Pet' }, '/components/schemas/Gift'];
    const expected = Object.fromEntries(Object.entries(direct).map(([ref, at]) => [ref, `${there}${at}`]));
    expect(targetsOf(document)).toEqual(expected);
    expect(targetsOf(document, throughReferences())).toEqual({
      ...expected,
      '#/$defs/Alias/properties/id': `${there}/$defs/Note/properties/id`,
      '#/$defs/Far/properties/id': '/components/schemas/Pet/properties/id',
      '#/$defs/Named/properties/id': `${there}/$defs/Note/properties/id`,
    });
  });

  it.each([
    ['nothing has the name', { A: { $ref: '#nope' }, size }],
    ['the anchor belongs to another `$id`', { A: { $ref: '#size' }, B: { $id: 'b', $defs: { size } } }],
    ['the anchor belongs to the document', { A: { $id: 'a', items: { $ref: '#size' } }, size }],
    [
      'the pointer leads to nothing below the `$id`',
      { A: { $id: 'a', items: { $ref: '#/components/schemas/size' } }, size },
    ],
    ['no `$id` is above it', { A: { $ref: '#/components/schemas/size' }, size }],
    ['the `$id` is no URI of its own', { A: { $id: '#a', $defs: {}, items: { $ref: '#/$defs' } }, B: { $id: '' } }],
    ['the reference leads to another document', { A: { $id: 'a', items: { $ref: 'other.json#size' } }, size }],
    ['the document has no names', { A: { $ref: '#size' } }],
  ])('leaves a reference to its reading from the root where %s', (_when, schemas) => {
    expect(targetsOf(schemasOf(schemas))).toEqual({});
  });

  it('takes no name from the document itself, which is no schema', () => {
    const document = { ...schemasOf({ A: { $ref: '#root' }, size }), $anchor: 'root', $id: 'https://shop.example/' };
    expect(targetsOf(document)).toEqual({});
  });

  it('gives a name two schemas have to the outermost, and the first of those', () => {
    const document = schemasOf({
      A: { $defs: { deep: { $anchor: 'twice', title: 'deep' } } },
      B: { $anchor: 'twice', title: 'first', $id: 5 },
      C: { $anchor: 'twice', title: 'second' },
      D: { $ref: '#twice' },
    });
    expect(targetsOf(document)).toEqual({ '#twice': '/components/schemas/B' });
  });

  it('takes no name from data, or from a property that is called like a keyword', () => {
    const named = { $anchor: 'a', type: 'string' };
    const values = { default: named, const: named, enum: [named], example: named, examples: [named], 'x-form': named };
    expect(targetsOf(schemasOf({ Values: values, A: { $ref: '#a' } }))).toEqual({});

    const properties = { $anchor: { type: 'string' }, $id: { type: 'string' }, default: named };
    expect(targetsOf(schemasOf({ Values: { properties }, A: { $ref: '#a' } }))).toEqual({
      '#a': '/components/schemas/Values/properties/default',
    });
  });

  it('reads each object once, also one that holds itself', () => {
    const node: Record<string, unknown> = { $anchor: 'node', properties: { next: { $ref: '#node' } } };
    node['items'] = node;
    expect(targetsOf(schemasOf({ Node: node, Again: node }))).toEqual({ '#node': '/components/schemas/Node' });
  });
});
