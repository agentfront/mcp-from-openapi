import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ParseError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import {
  MAX_COPIED_VALUES,
  MAX_MERGED_VALUES,
  ReferenceLimits,
  countAnyMerge,
  countMerge,
  weightOf,
} from '../reference-limits';
import type { LoadOptions } from '../types';

type Values = Record<string, unknown>;
const list = <T>(length: number, value: (index: number) => T): T[] =>
  Array.from({ length }, (_, index) => value(index));
const map = <T>(length: number, value: (index: number) => T, name = 'k'): Record<string, T> =>
  Object.fromEntries(list(length, (index) => [name + index, value(index)]));
const to = (name: string, beside: Values = {}): Values => ({ $ref: `#/components/schemas/${name}`, ...beside });

/** An API whose one tool returns the schema `use` */
const documentOf = (schemas: Values, use: string, openapi = '3.0.3') => ({
  openapi,
  info: { title: 'Shop', version: '1' },
  paths: {
    '/a': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: to(use) } } } } } },
  },
  components: { schemas: { t: { type: 'string' }, ...schemas } },
});
/** A `$ref` to another document, which `secureDefaults` leaves unread: `$RefParser` replaces the others */
const elsewhere = { elsewhere: { $ref: 'https://example.com/other.json' } };
const load = (document: object, options: LoadOptions = {}) =>
  OpenAPIToolGenerator.fromJSON(document, { secureDefaults: true, validate: false, ...options });

/** The error of a limit; `reason` is the source of a pattern */
const refusal = (reason: string) => ({
  name: 'ParseError',
  message: expect.stringMatching(new RegExp(`Its references are too complex: ${reason}`)),
  context: { rule: 'too-complex' },
});
const STEPS = 'following them takes more than [0-9.]+ steps';
const MERGED = `merging the keys beside a \\$ref copies more than ${MAX_MERGED_VALUES} values`;
const COPIED = `they copy more than ${MAX_COPIED_VALUES} values`;

/** `n` characters, but no more than an address may have */
const long = (n: number): string => 'k'.repeat(Math.min(n, 10_000));

/** Documents that pass a limit when `n` is large */
const shapes: Record<string, (n: number) => Values> = {
  'a pointer through keys that hold slashes': (n) => {
    const key = list(n, () => 'a').join('/');
    const nested = list(200, () => key).reduce<Values>((inner) => ({ [key]: inner }), { type: 'string' });
    return { nested, k0: to(`nested/${list(200, () => key).join('/')}`) };
  },
  'many objects beside one $ref, each over an object of many keys': (n) => ({
    wide: map(4 * n, () => 0, 'p'),
    target: { q: map(n, () => to('wide')) },
    x: to('target', { q: map(n, () => ({ z: 1 })) }),
    k0: { type: 'object' },
  }),
  // The path of a value is written once for the object above it
  'a long key above many objects': (n) => ({
    k0: { type: 'object' },
    x: { ['k'.repeat(n)]: list(n / 8, () => ({ a: 0 })) },
  }),
  'a long key above many references': (n) => ({
    k0: { type: 'object' },
    x: { [long(n)]: list(n / 20, () => to('t')) },
  }),
  'references below a long key whose pointers pass many others': (n) => ({
    k0: { type: 'object' },
    x: { [long(n)]: list(n / 500, () => to(`y${'/a'.repeat(70)}/z`, { title: 'X' })) },
    y: { a: to('y'), z: { type: 'string' } },
  }),
  'a chain of references with a key beside each': (n) => ({
    ...map(n / 100, (i) => to(i === 0 ? 'wide' : `c${i - 1}`, { title: 'X' }), 'c'),
    wide: { type: 'object', properties: {}, ...map(100, () => 0, 'x-') },
    k0: to('c0'),
  }),
  // `$RefParser` reads all of them for every reference to one
  'many keys beside a $ref, and references to them': (n) => ({
    k0: { a: list(n / 4, (i) => to(`wide/p${i}`)) },
    itself: to('itself'),
    wide: to('itself', map(n, () => ({ type: 'string' }), 'p')),
  }),
  // Every path is short, but the one through the references is long
  'long keys, one below each reference, above many objects': (n) => ({
    ...map(400, (i) => ({ ['p'.repeat(n / 100)]: to(`k${i + 1}`) })),
    k400: { a: list(n / 20, () => ({ a: 0 })) },
  }),
};
const ids: Record<string, (n: number) => Values> = {
  'a long $id above many others': (n) => ({
    k0: { type: 'object' },
    x: { $id: `https://example.com/${long(n)}/`, a: list(n / 20, () => ({ $id: 'a' })) },
  }),
  'many pointers through a long $id': (n) => ({
    k0: { a: list(n / 40, (i) => to(`x/p${i}`)) },
    x: { $id: `https://example.com/${long(n)}`, ...map(n / 40, () => ({ type: 'string' }), 'p') },
  }),
  'many references below a long id of JSON Schema draft-04': (n) => ({
    k0: { type: 'object' },
    x: {
      $schema: 'http://json-schema.org/draft-04/schema#',
      a: { id: `https://example.com/${long(n)}`, t: {}, a: list(n / 20, () => ({ $ref: '#/t' })) },
    },
  }),
};

describe('the limits of what $RefParser does for the references of a document', () => {
  describe.each<[string, (n: number) => Values, string, number, number, string]>([
    ...(
      [
        ['a pointer through keys that hold slashes', 1, 10, STEPS],
        ['many objects beside one $ref, each over an object of many keys', 20, 2000, MERGED],
        ['a long key above many objects', 1000, 200_000, STEPS],
        ['a long key above many references', 1000, 200_000, STEPS],
        ['references below a long key whose pointers pass many others', 1000, 200_000, STEPS],
        ['a chain of references with a key beside each', 1000, 100_000, STEPS],
        ['many keys beside a $ref, and references to them', 20, 8000, STEPS],
        ['long keys, one below each reference, above many objects', 1000, 100_000, STEPS],
      ] as const
    ).map(([name, ...rest]) => [name, shapes[name], '3.0.3', ...rest] as const),
    ...(
      [
        ['a long $id above many others', 1000, 200_000, STEPS],
        ['many pointers through a long $id', 1000, 200_000, STEPS],
        ['many references below a long id of JSON Schema draft-04', 1000, 200_000, STEPS],
      ] as const
    ).map(([name, ...rest]) => [name, ids[name], '3.1.0', ...rest] as const),
  ])('%s', (_name, schemas, openapi, few, many, reason) => {
    const generate = async (n: number, more: Values) =>
      (await load(documentOf({ ...schemas(n), ...more }, 'k0', openapi))).generateTools();

    it('are replaced when they are few', async () => {
      expect(await generate(few, elsewhere)).toHaveLength(1);
    });

    it('are refused when they are many', async () => {
      await expect(generate(many, elsewhere)).rejects.toMatchObject(refusal(reason));
    });

    it('have no such limit when no $ref leaves the document', async () => {
      const tools = await generate(many, {});
      expect(tools).toHaveLength(1);
    });
  });

  it('bounds the values copied apart from the steps, which grow with the document', async () => {
    const large = { large: list(150_000, () => 0) };
    const merges = shapes['many objects beside one $ref, each over an object of many keys'](520);
    const generator = await load(documentOf({ ...merges, ...large, ...elsewhere }, 'k0'));
    await expect(generator.generateTools()).rejects.toMatchObject(refusal(COPIED));
  });

  describe('counts what a merge copies before it is made', () => {
    const generate = async (schemas: Values, use = 'k0') =>
      (await load(documentOf({ ...schemas, ...elsewhere }, use))).generateTools();

    it('and not what it could copy', async () => {
      const schemas = { wide: map(3000, () => 0, 'p'), objects: to('t', { q: map(999, () => ({ z: 1 })) }) };
      expect(await generate(schemas, 't')).toHaveLength(1);
    });

    it('for all that pointers lead through', async () => {
      const long = { enum: list(60_000, (i) => i) };
      const animal = {
        type: 'object',
        properties: { ...map(60, () => ({ type: 'string' }), 'p'), long: { enum: [0] } },
      };
      // Each copies the long list, and leaves it on the way
      const schemas = (pointers: number) => ({
        animal,
        cat: to('animal', { properties: { long } }),
        k0: { allOf: list(pointers, (i) => to(`cat/properties/p${i}`)) },
      });
      expect(await generate(schemas(10))).toHaveLength(1);
      await expect(generate(schemas(40))).rejects.toMatchObject(refusal(MERGED));
    });

    it('for a copy that was made on the way of the pointer, by the most it can hold', async () => {
      const animal = {
        type: 'object',
        properties: { owner: { type: 'object', properties: { name: { type: 'integer' } } } },
      };
      const schemas = (rooms: number) => ({
        person: {
          type: 'object',
          properties: { name: { type: 'string' }, home: { properties: map(rooms, () => ({})) } },
        },
        animal,
        cat: to('animal', { properties: { owner: to('person') } }),
        // `$RefParser` replaces the references of `person` first
        k0: { type: 'object', properties: { person: to('person'), name: to('cat/properties/owner/properties/name') } },
      });
      expect(await generate(schemas(100))).toMatchObject([
        { outputSchema: { properties: { person: { type: 'object' }, name: { type: 'integer' } } } },
      ]);
      await expect(generate(schemas(2000))).rejects.toMatchObject(refusal(MERGED));
    });

    it('for a pointer that leads through two merges of a schema that holds itself', async () => {
      const person = { type: 'object', properties: { name: { type: 'string' }, friend: to('person') } };
      const schemas = {
        person,
        animal: { type: 'object', properties: { owner: to('person', { description: 'Who feeds it' }) } },
        cat: to('animal', { title: 'Cat' }),
        k0: { type: 'object', properties: { person: to('person'), name: to('cat/properties/owner/properties/name') } },
      };
      expect(await generate(schemas)).toMatchObject([{ outputSchema: { properties: { name: { type: 'string' } } } }]);
    });
  });

  it('counts a merge as `$RefParser` makes it, whatever is in the two values', async () => {
    // The class with the merge is not exported
    const ref = '../../node_modules/@apidevtools/json-schema-ref-parser/dist/lib/ref.js';
    const { default: $Ref } = (await import(ref)) as {
      default: { dereference(holder: object, target: object, options: object): unknown };
    };
    let seed = 1;
    const random = (below: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % below;
    };
    const copiedBy = (holder: object, target: object): number => {
      const define = jest.spyOn(Object, 'defineProperty');
      try {
        $Ref.dereference(holder, target, {});
        return define.mock.calls.length;
      } finally {
        define.mockRestore();
      }
    };
    let most = 0;
    for (let round = 0; round < 4_000; round++) {
      // Each value can hold those before it, more than once
      const values = list(2 + random(12), () => [{}, {}, {}, {}, [], Buffer.alloc(random(5))][random(6)]) as Values[];
      values.forEach((value, index) => {
        if (Buffer.isBuffer(value)) return;
        for (let i = random(5); i > 0; i--) {
          const held = random(3) === 0 || index === 0 ? i : values[random(index)];
          if (Array.isArray(value)) value.push(held);
          else value['abcd'[random(4)]] = held;
        }
      });
      const target = values[values.length - 1];
      const holder: Values = { $ref: '#/a', a: values[random(values.length)], b: values[random(values.length)] };
      const copied = copiedBy(holder, target);
      const counted = countMerge(holder, target, Infinity);
      expect(counted).toBeGreaterThanOrEqual(copied);
      // It counts the `$ref` itself, and keys of `target` that others take the place of
      expect(counted).toBeLessThanOrEqual(copied + 3);
      const weight = Math.max(...[holder, ...values].map(weightOf));
      expect(countAnyMerge(target, weight, Infinity)).toBeGreaterThanOrEqual(copied);
      most = Math.max(most, copied);
    }
    expect(most).toBeGreaterThan(50);
  });

  it('leaves every $ref that stays a plain value', async () => {
    const schemas = {
      // `$RefParser` writes where it found it into the first one
      circle: to('circle', { title: 'Circle' }),
      again: to('circle'),
      remote: { $ref: 'https://example.com/other.json', properties: { a: to('t') } },
    };
    const generator = await load(documentOf(schemas, 't'));
    await generator.generateTools();
    const { components } = generator.getDocument() as { components: { schemas: Record<string, object> } };
    const plain = { writable: true, enumerable: true, configurable: true };
    expect(Object.getOwnPropertyDescriptor(components.schemas['remote'], '$ref')).toEqual({
      value: 'https://example.com/other.json',
      ...plain,
    });
    expect(components.schemas['remote']).toMatchObject({ properties: { a: { type: 'string' } } });
    expect(Object.getOwnPropertyDescriptor(components.schemas['circle'], '$ref')).toEqual({
      value: expect.stringMatching(/^#\/components\/schemas\//),
      ...plain,
    });
  });

  it.each<[string, (spaces: string) => Values]>([
    ['a $ref', (spaces) => ({ x: to(`a${spaces}b`), [`a${spaces}b`]: {} })],
    ['a key above a $ref', (spaces) => ({ [`a${spaces}b`]: { items: { items: to('t') } } })],
    ['an $id', (spaces) => ({ x: { $id: `https://example.com/a${spaces}b` } })],
  ])('refuses 100 spaces in a row in %s', async (_name, schemas) => {
    const generate = async (spaces: number) =>
      (await load(documentOf({ ...schemas(' '.repeat(spaces)), ...elsewhere }, 't'))).generateTools();
    expect(await generate(99)).toHaveLength(1);
    await expect(generate(100)).rejects.toMatchObject(
      refusal('a \\$ref or \\$id, or a key above it, holds 100 spaces in a row'),
    );
  });

  it.each(['$ref', '$id'])('refuses a host of more than 253 characters in a %s', (key) => {
    const read = (length: number, readsOthers?: boolean) => () =>
      new ReferenceLimits(readsOthers).read({ a: { [key]: `https://${'h'.repeat(length)}:65535/${'p'.repeat(300)}` } });
    expect(read(253)).not.toThrow();
    expect(read(254)).toThrow('a $ref or $id names a host of more than 253 characters');
    // Nothing is read from it
    expect(read(254, false)).not.toThrow();
  });

  it.each<[string, number, (length: number) => Values]>([
    ['a $ref', 1, (length) => ({ $ref: `#/${'k'.repeat(length)}` })],
    ['an $id', 1, (length) => ({ $id: 'k'.repeat(length) })],
    ['a key above a $ref', 1, (length) => ({ ['k'.repeat(length)]: { $ref: '#' } })],
    ['a key in other letters, which are escapes', 6, (length) => ({ ['\u00e9'.repeat(length)]: { $ref: '#' } })],
    ['a key of halves of characters', 9, (length) => ({ ['\ud800'.repeat(length)]: { $ref: '#' } })],
  ])('refuses an address of more than 14,000 characters, by %s', (_name, characters, documentWith) => {
    const read = (length: number) => () => new ReferenceLimits().read(documentWith(length / characters));
    expect(read(13_986)).not.toThrow();
    expect(read(14_004)).toThrow('a $ref or $id has an address of more than 14000 characters');
  });

  it('counts an address that a YAML alias moves below a long key', () => {
    const shared = { a: { b: { $ref: `#/${'k'.repeat(6_000)}` } }, c: {} };
    const read = (length: number) => () => new ReferenceLimits().read({ shared, ['k'.repeat(length)]: { shared } });
    expect(read(7_900)).not.toThrow();
    expect(read(8_000)).toThrow('a $ref or $id has an address of more than 14000 characters');
  });

  it('refuses a document of more than 500 levels', () => {
    const nested = (levels: number) => list(levels, () => 0).reduce<Values>((inner) => ({ a: inner }), {});
    expect(() => new ReferenceLimits().read(nested(500))).not.toThrow();
    expect(() => new ReferenceLimits().read(nested(501))).toThrow('a document is more than 500 levels deep');
  });

  describe('the lists, maps and texts that references repeat', () => {
    const REPEATED = 'the lists, maps and texts they repeat have more than 500000 entries';
    const names = list(1_000, () => '');
    const text = 'x'.repeat(10_000);
    const properties = map(1_000, () => ({}), '');
    /** `uses` schemas with `keyword: { $ref }` to a value of a thousand entries, or about as many */
    const using = (keyword: string, value: unknown, uses: number, openapi = '3.0.3') => ({
      ...documentOf({ k0: { allOf: list(uses, () => ({ [keyword]: { $ref: '#/x-value' } })) } }, 'k0', openapi),
      'x-value': value,
    });
    const file = { 'x-file': elsewhere.elsewhere };

    describe.each<[string, object]>([
      ['in one document', {}],
      ['with another document', file],
    ])('%s', (_where, more) => {
      it.each<[string, unknown, number]>([
        ['required', names, 502],
        ['enum', names, 502],
        ['pattern', text, 502],
        ['properties', properties, 502],
      ])('are refused when `%s` has too many', async (keyword, value, uses) => {
        const generator = await load({ ...using(keyword, value, uses), ...more });
        const expected = {
          ...refusal(REPEATED),
          message: expect.stringMatching(/they repeat have more than 500000 entries$/),
        };
        // As often as it is asked for
        for (let call = 0; call < 2; call++) await expect(generator.generateTools()).rejects.toMatchObject(expected);
        await expect(generator.lint()).rejects.toMatchObject(expected);
      });

      it('are replaced when they have fewer', async () => {
        const generator = await load({ ...using('required', names, 500), ...more });
        expect(await generator.generateTools({ maxSchemaNodes: 1e6 })).toHaveLength(1);
      });

      it('are not counted in an extension, which no tool reads', async () => {
        expect(await (await load({ ...using('x-names', names, 600), ...more })).generateTools()).toHaveLength(1);
        expect(await (await load({ ...using('x-names', properties, 600), ...more })).generateTools()).toHaveLength(1);
      });

      it('and a schema is not among them, whatever it holds', async () => {
        const schema = { type: 'object', required: names, properties };
        expect(
          await (await load({ ...using('not', schema, 600), ...more })).generateTools({ maxSchemaNodes: 1e7 }),
        ).toHaveLength(1);
      });
    });

    it('also in an extension, when a reference leads there from a schema', async () => {
      const document = using('type', 'object', 0);
      const schemas = map(502, () => ({ required: { $ref: '#/x-names' } }), 's');
      const generator = await load({
        ...document,
        components: { schemas: { k0: { allOf: list(502, (i) => ({ $ref: `#/x-schemas/s${i}` })) } } },
        ...{ 'x-schemas': schemas, 'x-names': names },
      });
      await expect(generator.generateTools()).rejects.toMatchObject({ context: { rule: 'too-complex' } });
    });

    describe.each<[string, object]>([
      ['in one document', {}],
      ['with another document', file],
    ])('%s, also where', (_where, more) => {
      /** 502 schemas `s0`, `s1`, ... that share a map of a thousand properties */
      const schemas = map(502, () => ({ type: 'object', properties: { $ref: '#/x-value' } }), 's');
      const document = {
        ...documentOf({ k0: { allOf: list(502, (i) => to(`s${i}`)) }, ...schemas }, 'k0'),
        'x-value': properties,
        ...more,
      };

      it.each<[string, Values]>([
        [
          'an example uses the schemas first',
          { info: { title: 'Shop', version: '1', example: list(502, (i) => to(`s${i}`)) } },
        ],
        ['a reference uses them first as maps by names', { webhooks: map(502, (i) => ({ responses: to(`s${i}`) })) }],
      ])('%s', async (_first, first) => {
        const generator = await load({ ...first, ...document, ...first });
        await expect(generator.generateTools()).rejects.toMatchObject({ context: { rule: 'too-complex' } });
      });

      it('a schema with keys that look like extensions is a map by names too', async () => {
        const lists = map(502, () => ({ $ref: '#/x-names' }), 'x-');
        const k0 = { allOf: [{ $ref: '#/x-lists' }, { dependentRequired: { $ref: '#/x-lists' } }] };
        const generator = await load({
          ...documentOf({ k0 }, 'k0', '3.1.0'),
          'x-lists': lists,
          'x-names': names,
          ...more,
        });
        await expect(generator.generateTools()).rejects.toMatchObject({ context: { rule: 'too-complex' } });
      });
    });

    describe('in the copies that a text beside a $ref makes, with another document', () => {
      /** `uses` operations that return `schema`, each with a text of its own */
      const describing = (schema: Values, uses: number) => ({
        ...documentOf({}, 't'),
        paths: map(
          uses,
          (index) => ({
            get: {
              responses: { 200: { content: { 'application/json': { schema: to('k0', { title: `T${index}` }) } } } },
            },
          }),
          '/p',
        ),
        components: { schemas: { k0: schema } },
        ...file,
      });
      const generate = async (schema: Values, uses: number) => (await load(describing(schema, uses))).generateTools();

      it('are not counted in an `enum`, however long it is and often used', async () => {
        const currencies = list(1_000, (index) => `C${index}`);
        expect(await generate({ type: 'string', enum: currencies }, 3_000)).toHaveLength(3_000);
      });

      it('count a fifth', async () => {
        expect(await generate({ type: 'object', required: names }, 2_501)).toHaveLength(2_501);
        await expect(generate({ type: 'object', required: names }, 2_502)).rejects.toMatchObject(refusal(REPEATED));
        await expect(generate({ type: 'object', properties }, 2_502)).rejects.toMatchObject(refusal(REPEATED));
      });
    });
  });

  it('are the outcome of validate(), like any reference that cannot be read', async () => {
    const schemas = shapes['a pointer through keys that hold slashes'](10);
    const generator = await load(documentOf({ ...schemas, ...elsewhere }, 'k0'));
    expect(await generator.validate()).toMatchObject({
      valid: false,
      errors: [{ code: 'UNREADABLE_REFERENCE', message: expect.stringContaining('Its references are too complex') }],
    });
    await expect(generator.generateTools()).rejects.toThrow(ParseError);
  });

  describe('in another document', () => {
    /** The tools of an API whose schema `k0` is `x` of `text`, in a file of its own */
    const generate = async (text: string, pointer = '#/x', more: Record<string, string> = {}) => {
      const name = 'other.yaml';
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reference-limits-'));
      try {
        const file = path.join(directory, 'openapi.json');
        for (const [file, its] of Object.entries({ ...more, [name]: text })) {
          await fs.writeFile(path.join(directory, file), its);
        }
        await fs.writeFile(file, JSON.stringify(documentOf({ k0: { $ref: name + pointer } }, 'k0')));
        const options = { validate: false, refResolution: { allowedProtocols: ['file'] } };
        return await (await OpenAPIToolGenerator.fromFile(file, options)).generateTools();
      } finally {
        await fs.rm(directory, { recursive: true });
      }
    };
    /** Each alias twice in the next one: `n` lines are 2^n values */
    const aliases = (n: number, beside = '') =>
      ['l0: &l0 { z: 1 }', ...list(n, (i) => `l${i + 1}: &l${i + 1} { a: *l${i}, b: *l${i} }`), beside].join('\n');

    it('counts a YAML alias at every place it leads to', async () => {
      const x = '\nx: { type: string }';
      expect(await generate(aliases(10) + x)).toHaveLength(1);
      await expect(generate(aliases(40) + x)).rejects.toMatchObject(
        refusal('YAML aliases expand to more than 500000 values'),
      );
      const key = 'k'.repeat(1000);
      expect(await generate(`${aliases(10)}\nlong: { ${key}: *l5 }${x}`)).toHaveLength(1);
      await expect(generate(`${aliases(14)}\nlong: { ? ${key.repeat(20)} : *l14 }${x}`)).rejects.toMatchObject(
        refusal(STEPS),
      );
    });

    it('reads an alias that holds itself', async () => {
      expect(await generate('loop: &loop { again: *loop }\nx: { type: string }\n')).toHaveLength(1);
    });

    it('reads a whole document, values that are no objects, and files that are no documents', async () => {
      const whole = 'type: string\ntitle: { $ref: "#/name" }\nnot: { $ref: "#/none" }\nname: X\nnone:\n';
      expect(await generate(whole, '')).toMatchObject([{ outputSchema: { type: 'string', title: 'X' } }]);
      const image = { parse: (): unknown => Buffer.from([1]) };
      const { image: parser } = new ReferenceLimits().parsers({ image }, () => undefined);
      await expect(parser.parse()).resolves.toEqual(Buffer.from([1]));
    });

    it('counts the bytes of a file that is no document, which a merge copies one by one', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reference-limits-'));
      const load = async (bytes: number) => {
        await fs.writeFile(path.join(directory, 'logo.png'), Buffer.alloc(bytes));
        const document = documentOf({ logo: { $ref: 'logo.png', title: 'Logo' } }, 't');
        const file = path.join(directory, 'openapi.json');
        await fs.writeFile(file, JSON.stringify(document));
        const options = { validate: false, refResolution: { allowedProtocols: ['file'] } };
        return (await OpenAPIToolGenerator.fromFile(file, options)).generateTools();
      };
      try {
        expect(await load(1000)).toHaveLength(1);
        await expect(load(MAX_MERGED_VALUES)).rejects.toMatchObject(refusal(MERGED));
      } finally {
        await fs.rm(directory, { recursive: true });
      }
    });

    it('does not read a refused document with the next parser', async () => {
      const second = jest.fn();
      const visit = jest.fn();
      const limits = new ReferenceLimits();
      const document = { [' '.repeat(100)]: { $ref: '#' } };
      const first = { parse: (): unknown => document };
      const parsers = limits.parsers({ first, second: { parse: second as () => unknown } }, visit);
      await expect(parsers.first.parse()).rejects.toThrow('100 spaces in a row');
      await expect(parsers.second.parse()).rejects.toThrow('100 spaces in a row');
      expect(second).not.toHaveBeenCalled();
      expect(visit.mock.calls).toEqual([[document]]);
    });

    describe('with merge keys', () => {
      const keys = (n: number) => list(n, (i) => `k${i}: 1`).join(', ');

      it('reads them, as in the document itself', async () => {
        const base = 'base: &base { type: object, required: [a], title: Base }\n';
        for (const key of ['<<:', '<< :', '!!merge <<:']) {
          expect(await generate(`${base}x: { ${key} *base, title: X }\n`)).toMatchObject([
            { outputSchema: { type: 'object', required: ['a'], title: 'X' } },
          ]);
        }
        expect(await generate(`${base}x:\n  ? << # all of it\n  : *base\n  title: X\n`)).toMatchObject([
          { outputSchema: { type: 'object', required: ['a'], title: 'X' } },
        ]);
        // The line of the key begins in a text, like a comment
        expect(await generate(`${base}x: { description: "A text\n  # of two lines", <<: *base }\n`)).toMatchObject([
          { outputSchema: { type: 'object', required: ['a'], title: 'Base', description: 'A text # of two lines' } },
        ]);
        // A key in quotes is none, and a comment can hold anything
        const [{ outputSchema }] = await generate('# <<: *base\nx: { type: string, "<<": { type: object } }\n');
        expect(outputSchema).toMatchObject({ type: 'string', '<<': { type: 'object' } });
      });

      it('reads all else as in a document without them, whatever version it names', async () => {
        const text = (key: string) =>
          `%YAML 1.1\n---\nbase: &base { type: string }\nx: { ${key}: *base, enum: [yes, 0o14, 2024-01-31, ~, 1_000] }\n`;
        const [{ outputSchema }] = await generate(text('<<'));
        expect(outputSchema).toMatchObject({ type: 'string', enum: ['yes', 12, '2024-01-31', null, '1_000'] });
        const [{ outputSchema: other }] = await generate(text('x-base'));
        expect(other).toMatchObject({ enum: (outputSchema as { enum: unknown[] }).enum });
      });

      it('sets no limit for a comment about one, or a text', async () => {
        const text = `a: &a 1\nl: [${list(2_001, () => '*a').join(', ')}]\nx: { type: string }\n`;
        expect(
          await generate(`# <<: *a\n  # <<: *a\nb: 1 # <<: *a\nc: shift << :a\nd: "<<: *a"\n${text}`),
        ).toHaveLength(1);
        await expect(generate(`m: { <<: {} }\n${text}`)).rejects.toMatchObject(
          refusal('The YAML document uses more than 2000 aliases$'),
        );
      });

      it('names the place of one that merges nothing', async () => {
        await expect(generate('x:\n  type: string\n  <<: text\n')).rejects.toMatchObject({
          message: expect.stringContaining('Merge sources must be maps or map aliases at line 3, column 3'),
          context: { rule: 'invalid-document' },
        });
      });

      it('counts what they repeat in all documents together', async () => {
        // 200 times 1,001 values in one, and as many in another: more than each may have, but no more than one of them
        const wide = (uses: number) => `m: &m { ${keys(500)} }\nl: [${list(uses, () => '{ <<: *m }').join(', ')}]\n`;
        const text = (uses: number) => `${wide(uses)}x: { type: string }\n`;
        expect(await generate(text(400))).toHaveLength(1);
        // The same is refused in an API of one document, so nothing says that it is not
        await expect(generate(text(600))).rejects.toMatchObject(
          refusal('The merge keys of the YAML document repeat more than 500000 values$'),
        );
        await expect(
          generate(text(300) + 'y: { $ref: "more.yaml" }\n', '#/x', { 'more.yaml': wide(300) }),
        ).rejects.toMatchObject(refusal('the merge keys of the YAML documents repeat more than 500000 values$'));
      });

      it('reads at most 2,000,000 characters of such a document, and 10,000,000 of all that may be one', async () => {
        const text = (characters: number, more = '', key = 'm: { <<: {} }') =>
          `# ${'x'.repeat(characters)}\n${key}\nx: { type: string }\n${more}`;
        await expect(generate(text(2_000_000))).rejects.toMatchObject(
          refusal('a YAML document with merge keys has more than 2000000 characters'),
        );
        const files = (count: number) => Object.fromEntries(list(count, (i) => [`f${i}.yaml`, text(1_900_000)]));
        const uses = (count: number) =>
          text(1_900_000, `y: [${list(count, (i) => `{ $ref: "f${i}.yaml" }`).join(', ')}]\n`);
        expect(await generate(uses(4), '#/x', files(4))).toHaveLength(1);
        const tooMany = refusal('the YAML documents with "<<" have more than 10000000 characters');
        await expect(generate(uses(5), '#/x', files(5))).rejects.toMatchObject(tooMany);
        // One that has none is searched for them, whatever its length
        const comment = (characters: number) => generate(text(characters, '', '# <<: *a'));
        expect(await comment(9_900_000)).toHaveLength(1);
        await expect(comment(10_000_000)).rejects.toMatchObject(tooMany);
      });
    });
  });

  it('knows the one version of $RefParser it wraps', async () => {
    const { dependencies } = JSON.parse(await fs.readFile(path.join(__dirname, '../../package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(dependencies['@apidevtools/json-schema-ref-parser']).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
