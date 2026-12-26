import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ParseError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { MAX_COPIED_VALUES, MAX_MERGE_TIME_MS, MAX_MERGED_VALUES, ReferenceLimits } from '../reference-limits';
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
const TIME = `merging the keys beside a \\$ref that others lead through takes longer than ${MAX_MERGE_TIME_MS} ms`;
const MERGED = `the keys beside a \\$ref can copy more than ${MAX_MERGED_VALUES} values at once`;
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

  it('counts an object a merge makes wider than those of the document', async () => {
    const schemas = {
      wide: map(1500, () => 0, 'p'),
      wider: to(
        'wide',
        map(1500, () => 0, 'q'),
      ),
      objects: to(
        't',
        map(999, () => ({})),
      ),
      ...elsewhere,
    };
    expect(schemas.objects).toMatchObject({ k998: {} });
    await expect((await load(documentOf(schemas, 't'))).generateTools()).rejects.toMatchObject(refusal(MERGED));
    const narrower = {
      ...schemas,
      wider: to(
        'wide',
        map(400, () => 0, 'q'),
      ),
    };
    expect(await (await load(documentOf(narrower, 't'))).generateTools()).toHaveLength(1);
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

  it('bounds the time of the merges that pointers lead through', async () => {
    const schemas = {
      k0: { allOf: [to('x/a'), to('x/b'), to('x/c')] },
      x: to('target', { title: 'X' }),
      target: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' } },
      ...elsewhere,
    };
    const generate = async () => (await load(documentOf(schemas, 'k0'))).generateTools();
    expect(await generate()).toHaveLength(1);
    let now = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => (now += MAX_MERGE_TIME_MS * 0.6));
    try {
      await expect(generate()).rejects.toMatchObject(refusal(TIME));
    } finally {
      clock.mockRestore();
    }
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
    const generate = async (text: string, pointer = '#/x') => {
      const name = 'other.yaml';
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reference-limits-'));
      try {
        const file = path.join(directory, 'openapi.json');
        await fs.writeFile(path.join(directory, name), text);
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
      await expect(new ReferenceLimits().parsers({ image }).image.parse()).resolves.toEqual(Buffer.from([1]));
    });

    it('does not read a refused document with the next parser', async () => {
      const second = jest.fn();
      const limits = new ReferenceLimits();
      const parsers = limits.parsers({
        first: { parse: (): unknown => ({ [' '.repeat(100)]: { $ref: '#' } }) },
        second: { parse: second as () => unknown },
      });
      await expect(parsers.first.parse()).rejects.toThrow('100 spaces in a row');
      await expect(parsers.second.parse()).rejects.toThrow('100 spaces in a row');
      expect(second).not.toHaveBeenCalled();
    });
  });

  it('knows the one version of $RefParser it wraps', async () => {
    const { dependencies } = JSON.parse(await fs.readFile(path.join(__dirname, '../../package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(dependencies['@apidevtools/json-schema-ref-parser']).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
