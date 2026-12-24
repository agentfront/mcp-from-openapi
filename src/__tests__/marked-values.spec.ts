import { MarkedValues } from '../marked-values';

const id = { type: 'integer', readOnly: true };
const pet = { type: 'object', properties: { id, name: { type: 'string' } } };
const rex = { id: 1, name: 'Rex' };

/** `value` without its readOnly values, or `undefined` when it took too long */
const omit = (value: unknown, schema: unknown, maxNodes?: number): any =>
  new MarkedValues('readOnly', maxNodes).omit([value], schema)?.[0];

/**
 * The processor time `work` takes, in ms: what other processes do does not
 * count. The limits below leave room for a slow machine. Without a bound the
 * work takes minutes.
 */
const timeOf = (work: () => void): number => {
  const started = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
};

describe('MarkedValues', () => {
  it('leaves out the values of the properties the schema marks, and changes nothing it is given', () => {
    const schema = { type: 'object', properties: { pet, pets: { type: 'array', items: pet }, any: {}, all: true } };
    const example = { pet: rex, pets: [rex, 'Rex', null], any: rex, all: rex, other: rex };

    expect(omit(example, schema)).toEqual({ ...example, pet: { name: 'Rex' }, pets: [{ name: 'Rex' }, 'Rex', null] });
    expect(example.pet).toEqual({ id: 1, name: 'Rex' });
    expect(new MarkedValues('writeOnly').omit([rex, 1], pet)).toEqual([rex, 1]);
    expect(new MarkedValues('readOnly').omit([rex, 1, [rex]], undefined)).toEqual([rex, 1, [rex]]);
  });

  it.each([
    [
      'the items of a tuple',
      { prefixItems: [{}, pet], items: { type: 'string' } },
      [1, rex, 'a'],
      [1, { name: 'Rex' }, 'a'],
    ],
    [
      'the values of a map',
      { additionalProperties: pet, properties: { own: {} } },
      { a: rex, own: rex },
      { a: { name: 'Rex' }, own: rex },
    ],
    ['a member of allOf', { allOf: [true, { type: 'object' }, { allOf: [pet] }] }, rex, { name: 'Rex' }],
    ['a variant', { anyOf: [{ oneOf: [{ type: 'string' }, pet] }] }, rex, { name: 'Rex' }],
    [
      'definitions of one property in several members',
      {
        allOf: [
          { properties: { pet: { properties: { id } } } },
          { properties: { pet: { properties: { name: id } } } },
          { properties: { pet: true } },
        ],
      },
      { pet: rex },
      { pet: {} },
    ],
    [
      'a map beside a member that names the property',
      {
        properties: { pet: {} },
        allOf: [{ additionalProperties: pet }, { additionalProperties: { properties: { name: id } } }],
      },
      { pet: rex, other: rex },
      { pet: {}, other: {} },
    ],
    [
      'lists of several members',
      { allOf: [{ items: pet }, { items: { properties: { name: id } } }, { properties: {} }] },
      [rex],
      [{}],
    ],
  ])('reads %s', (_label, schema, example, expected) => {
    expect(omit(example, schema)).toEqual(expected);
  });

  describe('of a union leaves out what every variant that names it marks', () => {
    const open = { properties: { id: { type: 'string' } } };
    const none = { properties: { name: {} } };
    it.each([
      ['one variant marks it, the other does not', { anyOf: [pet, open] }, rex, rex],
      ['the same in a oneOf, in the other order', { oneOf: [open, pet] }, rex, rex],
      ['both mark it', { anyOf: [pet, { properties: { id } }] }, rex, { name: 'Rex' }],
      ['the other names it as a boolean schema', { anyOf: [pet, { properties: { id: true } }] }, rex, rex],
      // Nearly every object is open: that variant says nothing of `id`
      ['the other does not name it', { anyOf: [pet, none] }, rex, { name: 'Rex' }],
      ['the other accepts anything', { anyOf: [true, pet, {}] }, rex, { name: 'Rex' }],
      ['the other is a map', { anyOf: [pet, { additionalProperties: { type: 'string' } }] }, rex, rex],
      ['the schema marks it beside the union', { ...pet, anyOf: [open, none] }, rex, { name: 'Rex' }],
      [
        'a member of each variant marks it',
        { oneOf: [{ allOf: [open, pet] }, { allOf: [pet, none] }] },
        rex,
        { name: 'Rex' },
      ],
      ['one of two unions marks it', { anyOf: [open, none], oneOf: [pet, none] }, rex, { name: 'Rex' }],
      ['a union in a variant does not', { anyOf: [pet, { oneOf: [none, open] }] }, rex, rex],
      ['there is no variant', { ...pet, anyOf: [], oneOf: 'none' }, rex, { name: 'Rex' }],
    ])('when %s', (_label, schema, example, expected) => {
      expect(omit(example, schema)).toEqual(expected);
      // Below a property, in a list and in a map
      const list = { type: 'array', items: { properties: { a: schema }, additionalProperties: schema } };
      expect(omit([{ a: example, b: example }], list)).toEqual([{ a: expected, b: expected }]);
    });

    it('also when the variants describe a property above it', () => {
      const schema = { anyOf: [{ properties: { pet } }, { properties: { pet: open } }, none] };
      expect(omit({ pet: rex }, schema)).toEqual({ pet: rex });
      const marked = { anyOf: [{ properties: { pet } }, { properties: { pet: none } }, { items: pet }] };
      expect(omit({ pet: rex }, marked)).toEqual({ pet: { name: 'Rex' } });
      expect(omit([rex], { anyOf: [{ items: pet }, { items: open }] })).toEqual([rex]);
    });

    it('and what a slot of a tuple does not mark can be in each slot', () => {
      expect(omit([rex, rex], { prefixItems: [pet, open] })).toEqual([rex, rex]);
      expect(omit([rex, rex], { prefixItems: [pet, none], items: pet })).toEqual([{ name: 'Rex' }, { name: 'Rex' }]);
    });

    it('in schemas and examples that contain themselves', () => {
      const leaf = { properties: { id } };
      const branch: any = { properties: { id } };
      const other: any = { anyOf: [branch, leaf] };
      const node: any = { anyOf: [leaf, branch, { properties: { next: other } }] };
      branch.properties.next = node;
      const loop: any = { id: 1 };
      loop.next = { id: 2, next: loop };

      const copy = omit(loop, node);
      expect(Object.keys(copy)).toEqual(['next']);
      expect(Object.keys(copy.next)).toEqual(['next']);
      // The variants of a union that is a variant of itself
      const self: any = { oneOf: [leaf] };
      self.oneOf.push(self, { allOf: [self] });
      expect(omit(rex, self)).toEqual({ name: 'Rex' });
    });

    describe('whatever was read before, when unions contain each other', () => {
      it('in two that are variants of each other', () => {
        const pets = (): any => {
          const base: any = { properties: { id } };
          const kind: any = { properties: { name: {} }, oneOf: [base] };
          base.oneOf = [kind];
          return { base, kind };
        };
        const { base, kind } = pets();
        const marked = new MarkedValues('readOnly');
        expect(marked.omit([rex], base)).toEqual([{ name: 'Rex' }]);
        expect(marked.omit([rex], kind)).toEqual([{ name: 'Rex' }]);
        expect(omit(rex, pets().kind)).toEqual({ name: 'Rex' });
      });

      it('in 2,000 groups of generated ones', () => {
        // A linear congruential generator: the same schemas in every run
        let state = 120;
        const random = (below: number) => {
          state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
          return Math.floor((state / 2 ** 32) * below);
        };
        const names = ['a', 'b', 'c'];
        const example = Object.fromEntries(names.map((name) => [name, { a: 1, b: { c: 2 }, c: 3 }]));
        let circular = 0;
        for (let group = 0; group < 2_000; group++) {
          const schemas: any[] = Array.from({ length: 2 + random(4) }, () => ({ properties: {} }));
          const some = () => Array.from({ length: 1 + random(2) }, () => schemas[random(schemas.length)]);
          for (const schema of schemas) {
            for (const name of names) {
              if (random(2))
                schema.properties[name] = random(3) ? { readOnly: random(2) === 0 } : schemas[random(schemas.length)];
            }
            if (random(2)) schema.oneOf = some();
            if (random(4) === 0) schema.anyOf = some();
            if (random(4) === 0) schema.allOf = some();
          }
          const alone = schemas.map((schema) => omit(example, schema));
          const marked = new MarkedValues('readOnly');
          for (const schema of [...schemas].reverse()) marked.omit([example], schema);
          expect(schemas.map((schema) => marked.omit([example], schema)?.[0])).toEqual(alone);
          if (schemas[0].oneOf?.some((variant: any) => variant.oneOf?.includes(schemas[0]))) circular++;
        }
        expect(circular).toBeGreaterThan(50);
      });

      it('and one that leads to no circle is read once', () => {
        /** `schema` at the end of 2^40 paths: each level is a variant of two at the level above */
        const levelsOf = (schema: object) => {
          let level = schema;
          for (let count = 0; count < 40; count++) level = { anyOf: [{ oneOf: [level] }, { oneOf: [level, none] }] };
          return level;
        };
        expect(omit(rex, levelsOf(pet), 1_000)).toEqual({ name: 'Rex' });
        // Above, and beside, two that contain each other
        const first: any = { properties: { id } };
        first.oneOf = [{ oneOf: [first] }];
        expect(omit(rex, levelsOf(first), 1_000)).toEqual({ name: 'Rex' });
        first.oneOf.push(levelsOf(pet));
        expect(omit(rex, first, 1_000)).toEqual({ name: 'Rex' });
      });
    });

    describe('in a hierarchy: each kind is allOf the base, and the base is oneOf the kinds', () => {
      const hierarchy = (count: number) => {
        const base: any = { type: 'object', properties: { id, name: {} } };
        base.oneOf = Array.from({ length: count }, (_, index) => ({
          allOf: [
            base,
            { properties: { [`own${index}`]: id, [`other${index}`]: {}, tag: index === 0 ? id : { type: 'string' } } },
          ],
        }));
        return { base, kinds: base.oneOf };
      };
      const example = { id: 1, name: 'Rex', tag: 't', own0: 1, own1: 1, other1: 1 };

      it.each([2, 12, 2_000])('of %d kinds, each read for what it says itself', (count) => {
        const { base, kinds } = hierarchy(count);
        const marked = new MarkedValues('readOnly', 25_000);
        // Of the base, `tag` is marked in one kind only
        expect(marked.omit([example], base)).toEqual([{ name: 'Rex', tag: 't', other1: 1 }]);
        // Nothing of the first kind applies to the second, not even its name
        expect(marked.omit([example], kinds[1])).toEqual([{ name: 'Rex', tag: 't', own0: 1, other1: 1 }]);
        expect(marked.omit([example], kinds[0])).toEqual([{ name: 'Rex', own1: 1, other1: 1 }]);
      });

      it('but a variant that is a member of allOf without a circle takes nothing from its union', () => {
        const schema = { allOf: [none], anyOf: [none, pet] };
        expect(omit(rex, schema)).toEqual({ name: 'Rex' });
      });
    });

    it('up to 500 unions in each other: no one writes more, and the example of one is left out', () => {
      const unions = (count: number) => {
        let schema: object = pet;
        for (let level = 0; level < count; level++) schema = { anyOf: [none, schema] };
        return schema;
      };
      expect(omit(rex, unions(500))).toEqual({ name: 'Rex' });
      expect(omit(rex, unions(20_000))).toBeUndefined();
      // Nor does it show a part of what was read of it before
      const marked = new MarkedValues('readOnly');
      const deep = unions(501);
      for (let time = 0; time < 2; time++) expect(marked.omit([rex], deep)).toBeUndefined();
    });
  });

  it('keeps a property called __proto__', () => {
    const example = JSON.parse('{"id":1,"__proto__":{"id":2}}');
    expect(JSON.stringify(omit(example, pet))).toBe('{"__proto__":{"id":2}}');
  });

  it('passes on an error that is not its own', () => {
    const example = Object.defineProperty({}, 'name', {
      enumerable: true,
      get: () => {
        throw new Error('no value');
      },
    });
    expect(() => omit(example, pet)).toThrow('no value');
  });

  describe('reads each value once with each schema', () => {
    /** A schema whose properties `left` and `right` are itself */
    const node: any = { type: 'object', properties: { id } };
    node.properties.left = node.properties.right = node;

    /** `value`, which counts how often its members are read */
    const counted = (value: object) => {
      const reads = { count: 0 };
      const proxy = new Proxy(value, {
        ownKeys: (target) => {
          reads.count++;
          return Reflect.ownKeys(target);
        },
      });
      return { proxy, reads };
    };

    it('however many paths lead to it', () => {
      const { proxy, reads } = counted({ id: 1, last: true });
      // 2^60 paths
      let example: object = proxy;
      for (let level = 0; level < 60; level++) example = { id: level, left: example, right: example };

      const time = timeOf(() => {
        let copy = omit(example, node);
        expect(copy.left).toBe(copy.right);
        for (let level = 0; level < 60; level++) {
          expect(Object.keys(copy)).toEqual(['left', 'right']);
          copy = copy.right;
        }
        expect(copy).toEqual({ last: true });
      });
      expect(reads.count).toBe(1);
      expect(time).toBeLessThan(5_000);
    });

    it('when it contains itself, directly or through others', () => {
      const self: any = { id: 1 };
      self.left = self;
      self.right = self;
      const copy = omit(self, node);
      expect(copy.left).toBe(copy);
      expect(copy.right).toBe(copy);
      expect(Object.keys(copy)).toEqual(['left', 'right']);

      const other: any = { id: 2, left: self };
      self.right = other;
      expect(Object.keys(omit(self, node).right.left.right)).toEqual(['left']);
      expect(Object.keys(omit([self], { type: 'array', items: node })[0].right)).toEqual(['left']);
    });

    it('at the end of a long chain of values', () => {
      let example: object = { id: 1, last: true };
      for (let level = 0; level < 20_000; level++) example = { id: level, left: example };

      let copy = omit(example, node);
      for (let level = 0; level < 20_000; level++) copy = copy.left;
      expect(copy).toEqual({ last: true });
    });

    it('at the end of a long chain of schemas, or of schemas that contain themselves', () => {
      let chain: object = pet;
      for (let level = 0; level < 20_000; level++) chain = { allOf: [chain] };
      expect(omit(rex, chain)).toEqual({ name: 'Rex' });

      const loop: any = { properties: { id } };
      loop.allOf = [loop, { anyOf: [loop, pet] }];
      expect(omit(rex, loop)).toEqual({ name: 'Rex' });
    });

    it('when many properties have the same schema of many variants', () => {
      const count = 5_000;
      const shared = { anyOf: Array.from({ length: count }, () => ({ properties: { id } })) };
      const names = Array.from({ length: count }, (_, index) => `p${index}`);
      const schema = { type: 'object', properties: Object.fromEntries(names.map((name) => [name, shared])) };
      const example = Object.fromEntries(names.map((name) => [name, { id: 1, name }]));

      const time = timeOf(() => {
        const copy = omit(example, schema);
        expect(Object.keys(copy)).toHaveLength(count);
        expect(copy.p7).toEqual({ name: 'p7' });
      });
      expect(time).toBeLessThan(5_000);
    });

    it('when a list has many items and its items many variants', () => {
      const count = 4_000;
      const variants = Array.from({ length: count }, (_, index) => ({ properties: { [`p${index}`]: id } }));
      const items = Array.from({ length: count }, (_, index) => ({ [`p${index}`]: index, name: 'Rex' }));

      const time = timeOf(() => {
        const copy = omit(items, { type: 'array', items: { anyOf: variants } });
        expect(new Set(copy.map((item: object) => JSON.stringify(item)))).toEqual(new Set(['{"name":"Rex"}']));
      });
      expect(time).toBeLessThan(5_000);
    });
  });

  describe('ends', () => {
    /**
     * Schemas and an example for which every order of `a` and `b` leads to
     * other schemas: after `a`, the schema `index` + 1 applies too
     */
    const states: any[] = Array.from({ length: 60 }, () => ({ properties: { id } }));
    states.forEach((state, index) => {
      const next = states[index + 1] ?? {};
      state.properties.b = index === 0 ? state : next;
      state.properties.a = index === 0 ? { allOf: [state, next] } : next;
    });
    const loop: any = { id: 1 };
    loop.a = loop.b = loop;

    it.each([
      ['without a node limit', undefined, 20_000],
      ['with the default one', 25_000, 5_000],
      ['with a low one', 100, 1_000],
    ])('and gives nothing when there are too many pairs, %s', (_label, maxNodes, limit) => {
      let copy: unknown = 'none';
      const time = timeOf(() => {
        copy = omit(loop, states[0], maxNodes);
      });
      expect(copy).toBeUndefined();
      expect(time).toBeLessThan(limit);
    });

    describe('without a step that grows with the document', () => {
      const count = 5_000;
      const many = <T>(length: number, of: (index: number) => T): T[] =>
        Array.from({ length }, (_, index) => of(index));
      /** An example whose `count` properties each have a schema of their own */
      const each = (schemaOf: (index: number) => object, value: unknown = {}) => {
        const names = many(count, (index) => `p${index}`);
        const properties = Object.fromEntries(names.map((name, index) => [name, schemaOf(index)]));
        return {
          schema: { properties: { id, ...properties } },
          value: Object.fromEntries(names.map((name) => [name, value])),
        };
      };
      const long = many(100_000, (index) => ({ minLength: index }));
      const texts = many(100_000, () => 'none');
      const wide = Object.fromEntries(many(20_000, (index) => [`a${index}`, true]));
      const variant = { properties: wide };

      it.each([
        // Of few schemas, each stands for many others
        ...(['properties', 'items', 'additionalProperties'] as const).map((keyword) => {
          const say = (schema: object) => ({ [keyword]: keyword === 'properties' ? { p: schema } : schema });
          const shared = { allOf: many(count, (index) => say({ minLength: index })) };
          const example = each((index) => ({ ...say({ maxLength: index }), anyOf: [shared] }));
          return [`the many schemas one stands for (${keyword})`, example] as const;
        }),
        ['a list of variants', each(() => ({ anyOf: long }))],
        ['a list of members', each(() => ({ allOf: long }))],
        ['a list of members that say nothing', each(() => ({ allOf: texts, anyOf: texts, oneOf: texts }))],
        ['a tuple', each(() => ({ prefixItems: long, items: texts }))],
        ['a list of properties', each(() => ({ properties: wide }))],
        ['the properties of a variant', each((index) => ({ minLength: index, anyOf: [variant] }))],
        ['a value', each((index) => ({ minLength: index }), long)],
      ])('in %s', (_label, { schema, value }) => {
        for (const [maxNodes, limit] of [
          [25_000, 5_000],
          [undefined, 20_000],
        ] as const) {
          let copy: unknown = 'none';
          const time = timeOf(() => {
            copy = omit(value, schema, maxNodes);
          });
          expect(copy).toBeUndefined();
          expect(time).toBeLessThan(limit);
        }
      });
    });

    describe('but loses nothing when no property is marked', () => {
      const plain = { minLength: 1 };
      const names = Array.from({ length: 300 }, (_, index) => `p${index}`);
      /** Few schemas, one of them with many variants that each of the others combines with its own */
      const schemaOf = (of: object) => {
        const shared = { anyOf: names.map((name) => ({ properties: { [name]: plain, name: plain } })) };
        return { properties: Object.fromEntries(names.map((name) => [name, { allOf: [shared, of] }])) };
      };
      const example = Object.fromEntries(names.map((name) => [name, rex]));

      it('whatever the example repeats', () => {
        const marked = new MarkedValues('readOnly', 2_000);
        const values = [example];
        expect(marked.omit(values, schemaOf({}))).toEqual([example]);
        expect(marked.lost).toBe(false);
        // A property that is marked for another direction is none
        expect(
          marked.omit(values, { ...schemaOf({}), items: true, allOf: [{ properties: { a: { writeOnly: true } } }] }),
        ).toEqual(values);
        expect(marked.lost).toBe(false);
      });

      it.each([
        ['a property', { properties: { a: id } }],
        ['a map', { additionalProperties: { items: { prefixItems: [{ properties: { a: id } }] } } }],
        ['a member', { allOf: [{ allOf: [{ properties: { a: id } }] }] }],
        ['a variant', { oneOf: [true, { anyOf: [{ items: [{ properties: { a: id } }] }] }] }],
      ])('and leaves the example out when one is, in %s', (_label, of) => {
        const marked = new MarkedValues('readOnly', 2_000);
        expect(marked.omit([example], schemaOf(of))).toBeUndefined();
        expect(marked.lost).toBe(true);
        // No example is none that is lost
        expect(marked.omit([], schemaOf(of))).toEqual([]);
      });

      it('and also when the schemas are too many to look at', () => {
        const marked = new MarkedValues('readOnly', 100);
        expect(marked.omit([example], schemaOf({}))).toBeUndefined();
        expect(marked.lost).toBe(true);
      });
    });

    it('after the steps of all the examples it is given', () => {
      const marked = new MarkedValues('readOnly', 100);
      const list = { type: 'array', items: pet };
      const example = Array.from({ length: 80 }, () => rex);
      const expected = Array.from({ length: 80 }, () => ({ name: 'Rex' }));
      expect(marked.omit([example], list)).toEqual([expected]);
      // A schema and an example read before cost nothing again but their values
      for (let more = 0; more < 3; more++) expect(marked.omit([example], list)).toEqual([expected]);
      expect(marked.omit([example], list)).toBeUndefined();
      expect(marked.omit([rex], pet)).toBeUndefined();
    });
  });
});
