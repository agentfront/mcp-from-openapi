import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ParseError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { MAX_COPIED_VALUES } from '../reference-limits';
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
/** A `$ref` to another document, which `secureDefaults` leaves unread */
const elsewhere = { elsewhere: { $ref: 'https://example.com/other.json' } };
const load = (document: object, options: LoadOptions = {}) =>
  OpenAPIToolGenerator.fromJSON(document, { secureDefaults: true, validate: false, ...options });

/** The error of a limit; `reason` is the source of a pattern */
const refusal = (reason: string) => ({
  name: 'ParseError',
  message: expect.stringMatching(new RegExp(`Its references are too complex: ${reason}`)),
  context: { rule: 'too-complex' },
});
const MERGED = `merging the keys beside a \\$ref copies more than ${MAX_COPIED_VALUES} values`;

/** `n` characters, but no more than an address may have */
const long = (n: number): string => 'k'.repeat(Math.min(n, 10_000));

/** Documents whose references take far more work than their size tells, unless each is followed once */
const shapes: Record<string, (n: number) => Values> = {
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

describe('the limits for the references of a document', () => {
  describe('in time that grows with the document', () => {
    it.each<[string, (n: number) => Values, string, number]>([
      ...Object.entries(shapes).map(([name, make]) => [name, make, '3.0.3', 20_000] as const),
      ...Object.entries(ids).map(([name, make]) => [name, make, '3.1.0', 20_000] as const),
    ])('are replaced: %s', async (_name, schemas, openapi, n) => {
      const started = process.cpuUsage();
      for (const more of [{}, elsewhere]) {
        const generator = await load(documentOf({ ...schemas(n), ...more }, 'k0', openapi));
        expect(await generator.generateTools()).toHaveLength(1);
      }
      const { user } = process.cpuUsage(started);
      // Many times what it takes, and far less than following each reference anew would
      expect(user / 1e6).toBeLessThan(20);
    });
  });

  /** `levels` objects in one another, each below a key with slashes that the pointer does not escape */
  const slashes = (keys: number, levels: number): Values => {
    const key = list(keys, () => 'a').join('/');
    const nested = list(levels, () => key).reduce<Values>((inner) => ({ [key]: inner }), { type: 'string' });
    return documentOf({ nested, k0: to(`nested/${list(levels, () => key).join('/')}`), ...elsewhere }, 'k0');
  };

  it('finds keys whose slashes a pointer does not escape, unless too many are tried', async () => {
    expect(await (await load(slashes(3, 40))).generateTools()).toMatchObject([{ outputSchema: { type: 'string' } }]);
    await expect((await load(slashes(100, 40))).generateTools()).rejects.toMatchObject(
      refusal('their pointers have too many keys that no document has'),
    );
  });

  it('refuses addresses that are too long together, which take as much time as their characters', async () => {
    const document = documentOf(ids['a long $id above many others'](200_000), 'k0', '3.1.0');
    await expect((await load({ ...document, 'x-elsewhere': elsewhere })).generateTools()).rejects.toMatchObject(
      refusal('the addresses of its references and `\\$id`s are too long together'),
    );
  });

  describe('counts what merging copies', () => {
    const generate = async (schemas: Values, use = 'k0') =>
      (await load(documentOf({ ...schemas, ...elsewhere }, use))).generateTools();

    it('for many objects beside one $ref, each over an object of many keys', async () => {
      const schemas = (n: number) => ({
        wide: map(4 * n, () => 0, 'p'),
        target: { q: map(n, () => to('wide')) },
        x: to('target', { q: map(n, () => ({ z: 1 })) }),
      });
      expect(await generate(schemas(20), 't')).toHaveLength(1);
      await expect(generate(schemas(2_000), 't')).rejects.toMatchObject(refusal(MERGED));
      // Nothing is merged when no $ref leaves the document
      expect(await (await load(documentOf(schemas(2_000), 't'))).generateTools()).toHaveLength(1);
    });

    it('for all that pointers lead through', async () => {
      const long = () => ({ enum: list(60_000, (i) => i) });
      const animal = {
        type: 'object',
        properties: { ...map(60, () => ({ type: 'string' }), 'p'), long: { enum: [0] } },
      };
      // One copies the long list, and all pointers lead through that
      const cats = (count: number) => ({
        animal,
        ...map(count, () => to('animal', { properties: { long: long() } }), 'cat'),
        k0: { allOf: list(40, (i) => to(`cat0/properties/p${i}`)) },
      });
      expect(await generate(cats(1))).toHaveLength(1);
      await expect(generate(cats(17))).rejects.toMatchObject(refusal(MERGED));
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

  it('leaves every $ref that stays a plain value', async () => {
    const schemas = {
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
      // Without the limit of a run: what a reference repeats is judged
      const generate = async (schema: Values, uses: number) =>
        (await load(describing(schema, uses))).generateTools({ maxTotalSchemaNodes: Infinity });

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
    const generator = await load(slashes(100, 40));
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
        refusal('The aliases of the YAML document expand to more than 10000000 characters$'),
      );
    });

    it('reads an alias that holds itself', async () => {
      expect(await generate('loop: &loop { again: *loop }\nx: { type: string }\n')).toHaveLength(1);
    });

    it('reads a whole document, values that are no objects, and files that are no documents', async () => {
      const whole = 'type: string\ntitle: { $ref: "#/name" }\nnot: { $ref: "#/none" }\nname: X\nnone:\n';
      expect(await generate(whole, '')).toMatchObject([{ outputSchema: { type: 'string', title: 'X' } }]);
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
        await expect(load(MAX_COPIED_VALUES)).rejects.toMatchObject(refusal(MERGED));
      } finally {
        await fs.rm(directory, { recursive: true });
      }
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

      it('sets no limit for the number of aliases, nor for a comment about one, or a text', async () => {
        const text = `a: &a 1\nl: [${list(20_001, () => '*a').join(', ')}]\nx: { type: string }\n`;
        expect(
          await generate(`# <<: *a\n  # <<: *a\nb: 1 # <<: *a\nc: shift << :a\nd: "<<: *a"\n${text}`),
        ).toHaveLength(1);
        expect(await generate(`m: { <<: {} }\n${text}`)).toHaveLength(1);
      });

      it('names the place of one that merges nothing', async () => {
        await expect(generate('x:\n  type: string\n  <<: text\n')).rejects.toMatchObject({
          message: expect.stringContaining('Merge sources must be maps or map aliases at line 3, column 3'),
          context: { rule: 'invalid-document' },
        });
      });

      it('counts what they repeat in all documents together', async () => {
        // Each use of `m` repeats 1,001 values
        const wide = (uses: number) => `m: &m { ${keys(500)} }\nl: [${list(uses, () => '{ <<: *m }').join(', ')}]\n`;
        const text = (uses: number) => `${wide(uses)}x: { type: string }\n`;
        // The same is refused in an API of one document, so nothing says that it is not
        await expect(generate(text(600))).rejects.toMatchObject(
          refusal('The merge keys of the YAML document repeat more than 500000 values$'),
        );
        await expect(
          generate(text(252) + 'y: { $ref: "more.yaml" }\n', '#/x', { 'more.yaml': wide(252) }),
        ).rejects.toMatchObject(refusal('the merge keys of the YAML documents repeat more than 500000 values$'));
      }, 30_000);
    });
  });
});
