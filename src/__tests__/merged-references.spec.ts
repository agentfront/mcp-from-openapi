import type { Place } from '../places';
import { MergedReferences, documentOf } from '../merged-references';
import { MAX_COPIED_VALUES } from '../reference-limits';
import { referenceAt } from '../reference-sites';
import { MissingTargetError, ReferencedDocuments } from '../referenced-documents';

type Values = Record<string, unknown>;

/** What `root` becomes in an API with `files`, whose names are relative to it */
const replaced = async <T extends object>(
  root: T,
  files: Record<string, unknown> = {},
  named: Map<object, Place> = new Map(),
): Promise<T> => {
  const read = async ({ url }: { url: string }) => {
    const file = files[url.slice(1)];
    return file instanceof Uint8Array ? file : JSON.stringify(file);
  };
  const documents = new ReferencedDocuments(read, () => undefined);
  await documents.load(root, '/api.json');
  const references = new MergedReferences(documents, named);
  return references.replaceIn(root) as T;
};

describe('MergedReferences', () => {
  describe('without anything beside a `$ref`', () => {
    it('puts the very object there that it leads to, wherever that is', async () => {
      const pet = { type: 'object' };
      const root = { pet, a: { $ref: '#/pet' }, b: [{ $ref: '#/a' }], c: { $ref: 'x.json#/pet' }, d: { $ref: 'x.json#/pet' } };
      const { a, b, c, d } = await replaced(root, { 'x.json': { pet: { $ref: 'y.json' } }, 'y.json': { type: 'string' } });
      expect(a).toBe(pet);
      expect(b[0]).toBe(pet);
      expect(c).toEqual({ type: 'string' });
      expect(d).toBe(c);
    });

    it('puts any other value there too', async () => {
      const values = { text: 'a', no: false, zero: 0, list: [1], nothing: null };
      const root = Object.fromEntries(Object.keys(values).map((key) => [key, { $ref: `x.json#/${key}` }]));
      expect(await replaced(root, { 'x.json': values })).toEqual(values);
    });

    it('reads a list by the numbers of its members only', async () => {
      const files = { 'x.json': { list: ['a', 'b'] } };
      expect(await replaced({ a: { $ref: 'x.json#/list/1' } }, files)).toEqual({ a: 'b' });
      for (const step of ['length', '01', '-1', '2', '1.0', '']) {
        await expect(replaced({ a: { $ref: `x.json#/list/${step}` } }, files)).rejects.toThrow(MissingTargetError);
      }
    });

    it('leaves a schema that contains itself an object that does', async () => {
      const node: Values = { next: { $ref: '#/node' }, all: { $ref: 'x.json' } };
      const root = await replaced({ node }, { 'x.json': [{ $ref: 'api.json#/node' }] });
      expect(root.node['next']).toBe(root.node);
      expect((root.node['all'] as unknown[])[0]).toBe(root.node);
    });

    it('follows a chain of any length', async () => {
      const length = 20_000;
      const chain = Object.fromEntries(Array.from({ length }, (_, i) => [`a${i}`, { $ref: `#/a${i + 1}` }]));
      const root: Values = { ...chain, [`a${length}`]: { type: 'string' } };
      const { a0 } = await replaced(root);
      expect(a0).toEqual({ type: 'string' });
    });

    it('goes through nesting of any depth', async () => {
      const levels = 20_000;
      let nested: Values = { $ref: '#/end' };
      for (let level = 0; level < levels; level++) nested = { a: nested };
      let value: unknown = (await replaced({ end: 5, nested })).nested;
      for (let level = 0; level < levels; level++) value = (value as Values)['a'];
      expect(value).toBe(5);
    });

    it('replaces the whole document', async () => {
      expect(await replaced({ $ref: 'x.json' }, { 'x.json': { a: { $ref: '#/b' }, b: 1 } })).toEqual({ a: 1, b: 1 });
    });
  });

  describe('a pointer', () => {
    it('goes on in what a reference on its way leads to', async () => {
      const x = { a: { $ref: 'y.json#/b' } };
      const y = { b: { c: { $ref: '#/d' } }, d: { e: 5 } };
      expect(await replaced({ value: { $ref: 'x.json#/a/c/e' } }, { 'x.json': x, 'y.json': y })).toEqual({ value: 5 });
    });

    it('reads what stands beside such a reference too, and that first', async () => {
      const x = { a: { $ref: '#/b', own: { x: 1 }, both: { x: 2 } }, b: { its: 3, both: { x: 4, y: 5 } } };
      const root = Object.fromEntries(['own/x', 'its', 'both/x', 'both/y'].map((key) => [key, { $ref: `x.json#/a/${key}` }]));
      expect(await replaced(root, { 'x.json': x })).toEqual({ 'own/x': 1, its: 3, 'both/x': 2, 'both/y': 5 });
    });

    it.each<[string, unknown]>([
      ['#/a~1b/c~0d', 1],
      ['#/a/b/c~0d', 1],
      ['#/a/b/e/f/g', 2],
      // The longest key is taken
      ['#/x/y/z', 3],
      ['#/x/y', 4],
      // Unless the first part of it is a key too
      ['#/z/y', 9],
      ['#/list/1', 6],
      ['#/null', null],
      ['#/', 7],
    ])('%s finds %p', async (ref, value) => {
      const x = { 'a/b': { 'c~d': 1, 'e/f': { g: 2 } }, 'x/y/z': 3, 'x/y': 4, 'z/y': 8, z: { y: 9 }, list: [5, 6], null: null, '': 7 };
      expect(await replaced({ value: { $ref: `x.json${ref}` } }, { 'x.json': x })).toEqual({ value });
    });

    it.each([
      ['#/none', '#/none', 'none'],
      ['#/a/b%20%C3%A9', '#/a/b é', 'b é'],
      ['#/a/100%25', '#/a/100%', '100%'],
      ['#/a/toString', '#/a/toString', 'toString'],
      ['#/text/length', '#/text/length', 'length'],
      ['#/null/x', '#/null/x', 'x'],
      ['#/list/2', '#/list/2', '2'],
    ])('%s fails', async (ref, shown, token) => {
      const document = replaced({ value: { $ref: `x.json${ref}` } }, { 'x.json': { a: {}, text: 'abc', null: null, list: [1] } });
      await expect(document).rejects.toThrow(MissingTargetError);
      await expect(document).rejects.toThrow(`Missing $ref pointer "${shown}". Token "${token}" does not exist.`);
    });
  });

  describe('with keys beside a `$ref`', () => {
    it('leaves a list the list it is, as a document alone does', async () => {
      const root = { a: { $ref: 'x.json', description: 'Own' }, b: { $ref: '#/list', title: 'Own' }, list: [2] };
      expect(await replaced(root, { 'x.json': [{ type: 'string' }] })).toEqual({ ...root, a: [{ type: 'string' }], b: [2] });
    });

    it('merges them with what it leads to, which stays as it is', async () => {
      const x = { type: 'object', title: 'X', required: ['a'], properties: { a: { type: 'string', title: 'A' }, b: {} } };
      const beside = { title: 'Own', required: ['b'], properties: { a: { title: 'Own a' }, c: {} }, extra: 1 };
      const root = { own: { $ref: 'x.json', ...beside }, plain: { $ref: 'x.json' } };
      const { own, plain } = await replaced(root, { 'x.json': x });
      expect(own).toEqual({
        type: 'object',
        title: 'Own',
        required: ['b'],
        properties: { a: { type: 'string', title: 'Own a' }, b: {}, c: {} },
        extra: 1,
      });
      expect(Object.keys(own)).toEqual(['title', 'required', 'properties', 'extra', 'type']);
      expect(plain).toEqual(x);
    });

    it('takes a list or a value of either over the other', async () => {
      const x = { a: [1], b: { c: 1 }, d: { e: 1 }, f: 1, g: { h: { i: 1 } } };
      const beside = { a: { z: 1 }, b: [2], d: 3, f: { j: 1 }, g: { h: null, list: [{ k: 1 }] } };
      const root = { x: { $ref: 'x.json', ...structuredClone(beside) } };
      expect(await replaced(root, { 'x.json': x })).toEqual({ x: beside });
    });

    it('takes a value that is no object as it is', async () => {
      const root = { a: { $ref: 'x.json#/a', title: 'T' }, b: { $ref: 'x.json#/b', title: 'T' } };
      expect(await replaced(root, { 'x.json': { a: 'text', b: null } })).toEqual({ a: 'text', b: null });
    });

    it('merges along a chain, the nearest first', async () => {
      const x = { a: { $ref: '#/b', p: 'a' }, b: { $ref: '#/c', p: 'b', q: 'b' }, c: { p: 'c', q: 'c', r: 'c' } };
      expect(await replaced({ a: { $ref: 'x.json#/a' } }, { 'x.json': x })).toEqual({ a: { p: 'a', q: 'b', r: 'c' } });
    });

    it('replaces the references in both, each relative to its own document', async () => {
      const root = {
        text: 'root',
        a: { $ref: 'sub/x.json', own: { $ref: '#/text' }, both: { mine: { $ref: '#/text' } }, over: { $ref: '#/text', z: 1 } },
      };
      const x = { text: 'x', its: { $ref: '#/text' }, both: { its: { $ref: '#/text' } }, over: { $ref: '#/map' }, map: { y: 1 } };
      const { a } = await replaced(root, { 'sub/x.json': x });
      expect(a).toMatchObject({ own: 'root', its: 'x', both: { mine: 'root', its: 'x' }, over: 'root' });
    });

    it('reads a `$ref` of only one of two objects that are merged', async () => {
      const x = { map: { y: 1 }, a: { b: { $ref: '#/map' }, c: { d: 1 } } };
      const root = { list: { e: 2 }, a: { $ref: 'x.json#/a', b: { z: 1 }, c: { $ref: '#/list' } } };
      expect(await replaced(root, { 'x.json': x })).toMatchObject({ a: { b: { y: 1, z: 1 }, c: { e: 2, d: 1 } } });
    });

    it('gives one answer, whatever the order of the keys', async () => {
      const x = { base: { properties: { a: { $ref: '#/text' } } }, text: { type: 'string', maxLength: 5 }, number: { type: 'integer' } };
      const parts = {
        plain: { $ref: 'x.json#/base' },
        merged: { $ref: 'x.json#/base', properties: { a: { $ref: 'x.json#/number' } } },
      };
      const { plain, merged } = parts;
      for (const root of [{ plain, merged }, { merged, plain }]) {
        const result = await replaced(structuredClone(root), { 'x.json': x });
        expect(result.merged).toMatchObject({ properties: { a: { type: 'integer' } } });
        expect(result.plain).toEqual({ properties: { a: { type: 'string', maxLength: 5 } } });
      }
    });

    it('gives the same for the same objects, whichever way leads to them', async () => {
      const x = {
        end: { type: 'object' },
        one: { in: {} },
        two: { in: { a: { $ref: '#/end', title: 'T' } } },
        first: { part: { $ref: '#/one', in: { a: { $ref: '#/two/in/a', description: 'D' } } } },
        second: { $ref: '#/first', part: { $ref: '#/two' } },
      };
      const root = { a: { $ref: 'x.json#/first/part/in/a' }, b: { $ref: 'x.json#/second/part/in/a' } };
      const { a, b } = await replaced(root, { 'x.json': x });
      expect(a).toEqual({ type: 'object', title: 'T', description: 'D' });
      expect(b).toEqual(a);
    });

    it('copies a key named `__proto__` like any other', async () => {
      const own = JSON.parse('{ "$ref": "x.json", "__proto__": { "a": 1 }, "deep": { "__proto__": { "b": 1 } } }');
      const x = JSON.parse('{ "deep": { "__proto__": { "c": 1 } } }');
      const { value } = await replaced({ value: own }, { 'x.json': x });
      expect(JSON.stringify(value)).toBe('{"__proto__":{"a":1},"deep":{"__proto__":{"c":1,"b":1}}}');
      expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
      expect(({} as Values)['a']).toBeUndefined();
    });
  });

  describe('a schema that contains itself', () => {
    it('through references with keys beside them has an end', async () => {
      const x = { node: { name: 'x', next: { $ref: '#/node', title: 'next' }, more: { $ref: '#/node', next: { own: 1 } } } };
      const { node } = await replaced({ node: { $ref: 'x.json#/node' } }, { 'x.json': x });
      const seen = new Set<unknown>([node]);
      for (const value of seen) for (const child of Object.values(value as Values)) if (Object(child) === child) seen.add(child);
      expect(seen.size).toBeLessThan(20);
      expect([...seen].every((value) => !Object.hasOwn(value as object, '$ref'))).toBe(true);
      const { next, more } = node as unknown as Record<string, Values>;
      expect(next).toMatchObject({ name: 'x', title: 'next', next: { title: 'next' } });
      expect(more).toMatchObject({ name: 'x', next: { own: 1, title: 'next', name: 'x' } });
    });

    it('has an end when the same keys are merged over it again and again', async () => {
      const x = { node: { name: 'x', more: { $ref: '#/node', more: { own: 1 } } } };
      const { node } = (await replaced({ node: { $ref: 'x.json#/node' } }, { 'x.json': x })) as Record<string, Values>;
      const second = (node['more'] as Values)['more'] as Values;
      expect(node['more']).toMatchObject({ name: 'x', more: { name: 'x', own: 1 } });
      expect((second['more'] as Values)['own']).toBe(1);
      expect(second['more']).toMatchObject({ name: 'x', own: 1 });
    });

    it('is one object for all that lead to it, where nothing stands beside them', async () => {
      const x = { node: { $ref: '#/base', title: 'Node' }, base: { left: { $ref: '#/node' }, right: { $ref: '#/node' } } };
      const root = { a: { $ref: 'x.json#/node' }, b: { $ref: 'x.json#/node' } };
      const { a, b } = (await replaced(root, { 'x.json': x })) as unknown as Record<string, Record<string, Values>>;
      expect(b).toBe(a);
      expect(a['left']).toMatchObject({ title: 'Node' });
      expect(a['left']).toBe(a['right']);
      // The first time is told from the second
      expect(a['left']).not.toBe(a);
      expect(a['left']['left']).toBe(a['left']);
    });
  });

  describe('references that only lead to one another', () => {
    it('stay, with the keys beside them', async () => {
      const root = { a: { $ref: '#/b' }, b: { $ref: '#/a' }, c: { $ref: 'x.json#/a', title: 'C' } };
      const { a, b, c } = await replaced(root, { 'x.json': { a: { $ref: '#/b' }, b: { $ref: '#/a' } } });
      expect([a, b].every(({ $ref }) => /^#\/[ab]$/.test($ref))).toBe(true);
      expect(c).toMatchObject({ $ref: expect.stringMatching(/^#\/[ab]$/), title: 'C' });
    });

    it('stay where they are merged once more', async () => {
      const x = { circle: { $ref: '#/circle', title: 'X' }, a: { b: { $ref: '#/circle' }, c: { d: { $ref: '#/circle' } } } };
      const root = { a: { $ref: 'x.json#/a', b: { own: 1 }, c: { d: [1] } }, list: { $ref: 'x.json#/a', b: [2] } };
      const { a, list } = await replaced(root, { 'x.json': x });
      expect(a).toMatchObject({ b: { $ref: '#/circle' }, c: { d: [1] } });
      expect(list).toMatchObject({ b: [2] });
    });

    it('are nowhere for a pointer below them', async () => {
      await expect(replaced({ a: { $ref: '#/a' }, b: { $ref: 'x.json' }, c: { $ref: '#/a/x' } }, { 'x.json': 1 })).rejects.toThrow(
        'Missing $ref pointer "#/a/x". Token "x" does not exist.',
      );
    });
  });

  describe('a reference that is read by a name', () => {
    const place = (value: unknown): Place => ({ value, within: null, key: '' }) as Place;

    it('leads to the schema with that name, and has nothing beside it', async () => {
      const root = { size: { type: 'integer' }, a: { $ref: '#size', title: 'dropped' }, b: { $ref: '#/a' }, c: { $ref: 'x.json' } };
      const named = new Map([[root.a, place(root.size)]]);
      const { a, b } = await replaced(root, { 'x.json': 1 }, named);
      expect(a).toBe(root.size);
      expect(b).toBe(root.size);
    });

    it('drops what stands beside each `$ref` before it, but not beside one that goes on below it', async () => {
      const root = {
        size: { type: 'object', properties: { a: { type: 'integer' } } },
        named: { $ref: '#size' },
        chain: { $ref: '#/named', title: 'dropped' },
        longer: { $ref: '#/chain', title: 'dropped' },
        below: { $ref: '#/chain/properties/a', title: 'kept' },
        c: { $ref: 'x.json' },
      };
      const named = new Map([[root.named, place(root.size)]]);
      const { size, chain, longer, below } = await replaced(root, { 'x.json': 1 }, named);
      expect(chain).toBe(size);
      expect(longer).toBe(size);
      expect(below).toEqual({ type: 'integer', title: 'kept' });
    });

    it('is any value in a circle of them', async () => {
      const root = { a: { $ref: '#b' }, b: { $ref: '#a' }, c: { $ref: 'x.json' } };
      const named = new Map([[root.a as object, place(root.b)], [root.b as object, place(root.a)]]);
      expect(await replaced(root, { 'x.json': 1 }, named)).toEqual({ a: {}, b: {}, c: 1 });
    });

    it('leads there from a copy too', async () => {
      const root = {
        size: { type: 'integer' },
        base: { x: { $ref: '#size' } },
        a: { $ref: '#/base', x: { title: 'beside' } },
        c: { $ref: 'x.json' },
      };
      const named = new Map([[root.base.x, place(root.size)]]);
      const { a } = await replaced(root, { 'x.json': 1 }, named);
      expect(a).toMatchObject({ x: { type: 'integer' } });
    });
  });

  it('remembers what stood at each place', async () => {
    const root = { a: { $ref: 'x.json#/b' }, list: [{ $ref: '#/a', title: 'T' }] };
    const { a, list } = await replaced(root, { 'x.json': { b: { c: 1 } } });
    expect(referenceAt(root, 'a', a)).toBe('x.json#/b');
    expect(referenceAt(list, '0', list[0])).toBe('#/a');
  });

  it('merges the bytes of a file that is no document, as many as may be copied', async () => {
    const merged = (length: number) => {
      const bytes = new Uint8Array(length);
      return replaced({ a: { $ref: 'x.png', title: 'T' } }, { 'x.png': bytes });
    };
    expect(await merged(2)).toEqual({ a: { title: 'T', 0: 0, 1: 0 } });
    await expect(merged(MAX_COPIED_VALUES)).rejects.toThrow('merging the keys beside a $ref copies more than 1000000 values');
  });
});

describe('documentOf', () => {
  it.each<[unknown, object]>([[{ a: 1 }, { a: 1 }], ['text', {}], [[1], {}], [null, {}], [undefined, {}]])('%p: %p', (value, document) => {
    expect(documentOf(value)).toEqual(document);
  });
});
