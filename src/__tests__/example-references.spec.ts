import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ExampleReferences } from '../example-references';
import { OpenAPIToolGenerator } from '../generator';
import type { LoadOptions } from '../types';

/** An object as .NET writes it: the pet of its owner is itself again */
const rex = (id = '1') => ({ $id: id, name: 'Rex', owner: { $id: `${id}0`, name: 'Ann', pets: [{ $ref: id }] } });
const pet = { type: 'object', properties: { name: { type: 'string' } } };

describe('ExampleReferences', () => {
  /** The texts of the `$ref`s that are left while those are out, which come back in the end */
  const left = (document: object, isFile = false): string[] => {
    const before = structuredClone(document);
    const examples = new ExampleReferences();
    examples.takeOut(document, isFile);
    const texts = [...JSON.stringify(document).matchAll(/"\$ref":"([^"]*)"/g)].map(([, text]) => text);
    examples.putBack(document);
    expect(document).toEqual(before);
    // The keys stand where they stood
    expect(JSON.stringify(document)).toBe(JSON.stringify(before));
    return texts;
  };

  it.each<[string, object]>([
    ['the example of a media type', { content: { 'application/json': { example: rex() } } }],
    ['an Example Object', { content: { 'application/json': { examples: { rex: { value: rex() } } } } }],
    ['the place of an Example Object', { content: { 'application/json': { examples: { rex: rex() } } } }],
    ['the examples of a response of Swagger 2.0', { responses: { 200: { examples: { 'application/json': rex() } } } }],
    ['the example of a schema', { components: { schemas: { Pet: { ...pet, example: rex() } } } }],
    ['the examples of a schema', { components: { schemas: { Pet: { ...pet, examples: [rex(), rex('2')] } } } }],
    ['the default of a schema', { components: { schemas: { Pet: { ...pet, default: rex() } } } }],
    ['an extension', { 'x-examples': { rex: rex() } }],
    ['two examples, one of which has the name', { a: { example: rex() }, b: { example: { pet: { $ref: '1' } } } }],
    [
      'an example with other keys around them',
      JSON.parse('{"example":{"$id":"1","twin":{"__proto__":{"a":1},"$ref":"1","b":2}}}') as object,
    ],
  ])('takes out those in %s', (_, document) => {
    expect(left(document)).toEqual([]);
    expect(left(document, true)).toEqual([]);
  });

  it('takes out one that is a word in an example of the document, but not in a file, which can hold schemas', () => {
    const media = { 'application/json': { example: rex('pet_rex-1') } };
    expect(left({ content: media })).toEqual([]);
    expect(left({ content: media }, true)).toEqual(['pet_rex-1']);
    // `value` and `default` are the names of schemas here
    const value = { $id: 'value', properties: { unit: { $ref: 'unit' }, next: { $ref: 'value' } } };
    expect(left({ $id: 'https://api.example.com/all.json', value, default: { $id: 'unit' } }, true)).toEqual([
      'unit',
      'value',
    ]);
  });

  it('knows its own from a key of the document that is called alike', () => {
    expect(left({ example: { ...rex(), '$ref of an example': '#/x' } })).toEqual([]);
  });

  it.each<[string, object, string]>([
    ['names no object there', { example: { $id: '2', pet: { $ref: '1' } } }, '1'],
    ['names an object that is no example', { a: { $id: '1' }, example: { pet: { $ref: '1' } } }, '1'],
    ['looks like the name of a file', { example: rex('rex.json') }, 'rex.json'],
    ['is a pointer', { example: rex('#/example') }, '#/example'],
    ['is a word in an extension, which can hold schemas', { 'x-schemas': rex('Pet') }, 'Pet'],
    ['is no number in an extension, but starts with one', { 'x-examples': rex('1.json') }, '1.json'],
    ['is in no example', { components: { schemas: { Pet: rex() } } }, '1'],
    ['is in no example, but its schema is called so', { schemas: { example: rex() } }, '1'],
    ['is in no list of examples, but its schema is called so', { schemas: { examples: rex() } }, '1'],
    ['is in an example, but names a schema', { 'x-schemas': { $id: 'Pet' }, example: { $ref: 'Pet' } }, 'Pet'],
    ['is in an extension, but names an object of an example', { 'x-pet': { $ref: '1' }, example: { $id: '1' } }, '1'],
  ])('leaves one that %s', (_, document, text) => {
    expect(left(document)).toEqual([text]);
  });

  // A file can be the example itself, and nothing in it says so
  const named = {
    $id: '1',
    value: { $id: '2' },
    'x-pets': [{ $ref: '2' }],
    // A value type of .NET has no `$id`
    price: { default: { $ref: '1' }, 'x-pet': { $ref: '1' } },
  };
  it.each<[string, object]>([
    ['the example itself', rex()],
    ['a map of examples', { rex: rex('10') }],
    ['an object with keys that mean something in OpenAPI', named],
    ['objects beside each other', { total: 3, items: [named, { $ref: '1' }, { $ref: '2' }] }],
    ['an object without a name, with a list that has one', { items: { $id: '1', $values: [7] }, value: { $ref: '1' } }],
    ['a map of schemas with names and examples', { pet: { $id: 'Pet', example: rex() } }],
  ])('takes out those in a file that is %s', (_, document) => {
    expect(left(document, true)).toEqual([]);
  });

  it.each<[string, object, string]>([
    ['a word, which can be the name of a schema', { pet: rex('Pet') }, 'Pet'],
    ['in an example, but names a schema', { pet: { $id: 'Pet' }, example: { $ref: 'Pet' } }, 'Pet'],
    ['in an extension, but names an object outside of it', { pet: { $id: '1' }, 'x-pet': { $ref: '1' } }, '1'],
    ['in a schema, when an example has such an object', { items: { $ref: '1' }, example: { $id: '1' } }, '1'],
    ['in a schema, when an extension has such an object', { items: { $ref: '1' }, 'x-pet': { $id: '1' } }, '1'],
    ['in a schema with a name', { $id: 'Pet', items: { $ref: '1' }, example: { $id: '1' } }, '1'],
    // `$RefParser` finds these, whatever they are called
    ['for a schema among others with names', { $id: 'all', pet: { $ref: '1' }, owner: { $id: '1' } }, '1'],
    [
      'for a schema of a file that names its dialect',
      { $schema: 'https://json-schema.org/draft/2020-12/schema', pet: { $ref: '1' }, owner: { $id: '1' } },
      '1',
    ],
  ])('leaves one in a file that is %s', (_, document, text) => {
    expect(left(document, true)).toEqual([text]);
  });

  it('leaves one that is no text', () => {
    expect(left({ example: { $id: 1, twin: { $ref: 1 }, list: { $ref: ['1'] } } })).toEqual([]);
  });

  it('reads no image, which a file can be, byte by byte', () => {
    const entries = jest.spyOn(Object, 'entries');
    try {
      new ExampleReferences().takeOut(Buffer.from([1]), true);
      expect(entries).not.toHaveBeenCalled();
    } finally {
      entries.mockRestore();
    }
  });

  it('reads a value that stands in several places as what it is in each', () => {
    const shared = rex('Pet');
    const places = { example: shared, 'x-pet': shared, schemas: { Pet: shared } };
    expect(left(places)).toEqual([]);
    expect(left(Object.fromEntries(Object.entries(places).reverse()))).toEqual([]);
  });

  it('puts them back in copies too', () => {
    const document = { example: rex() };
    const examples = new ExampleReferences();
    examples.takeOut(document);
    const [reference] = document.example.owner.pets;
    // `$RefParser` copies all that it merges, lists too
    const copy = { example: { ...document.example, owner: { pets: [{ ...reference }] } } };
    examples.putBack(copy);
    expect(copy.example.owner.pets).toEqual([{ $ref: '1' }]);
  });
});

describe('an example as .NET writes it', () => {
  type Values = Record<string, unknown>;
  const versions = ['3.0.3', '3.1.0', '3.2.0', '2.0'];
  /** An API that answers `schema` */
  const api = (version: string, schema: Values, example?: Values): Values => {
    const media = { schema, ...(example && { example }) };
    const response =
      version === '2.0'
        ? { schema, ...(example && { examples: { 'application/json': example } }) }
        : { content: { 'application/json': media } };
    const host = 'api.example.com';
    return {
      ...(version === '2.0'
        ? { swagger: version, host, schemes: ['https'], produces: ['application/json'] }
        : { openapi: version, servers: [{ url: `https://${host}` }] }),
      info: { title: 'Pets', version: '1' },
      paths: { '/pet': { get: { operationId: 'getPet', responses: { 200: { description: 'ok', ...response } } } } },
    };
  };
  const check = async (generator: OpenAPIToolGenerator, example: unknown) => {
    expect(await generator.validate()).toMatchObject({ valid: true });
    const tools = await generator.generateTools({ includeExamples: true });
    expect(tools).toMatchObject([
      { name: 'getPet', outputSchema: { properties: { name: { type: 'string' } }, examples: [example] } },
    ]);
    expect(generator.getDiagnostics()).toEqual([]);
    // Nothing of what it was called meanwhile is left
    expect(JSON.stringify([tools, generator.getDocument()])).not.toContain('$ref of');
  };
  const fromFiles = async (files: Record<string, unknown>, options: LoadOptions) => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'example-references-'));
    try {
      for (const [name, value] of Object.entries(files)) {
        await fs.writeFile(path.join(folder, name), JSON.stringify(value));
      }
      const generator = await OpenAPIToolGenerator.fromFile(path.join(folder, 'openapi.json'), options);
      await generator.initialize();
      return generator;
    } finally {
      await fs.rm(folder, { recursive: true });
    }
  };
  const local: LoadOptions = { refResolution: { allowedProtocols: ['file'] } };

  describe.each(versions)('in a document of %s', (version) => {
    it.each<[string, LoadOptions]>([
      ['that refers to no other', {}],
      ['whatever may be read', { secureDefaults: true }],
    ])('stays as it is written, in one %s', async (_, options) => {
      await check(await OpenAPIToolGenerator.fromJSON(api(version, pet, rex()), options), rex());
      const schema = { ...pet, example: rex() };
      await check(await OpenAPIToolGenerator.fromJSON(api(version, schema), options), rex());
    });

    it('stays as it is written beside references to other documents, also when a file is called like that', async () => {
      const files = { 'openapi.json': api(version, { $ref: 'pet.json' }, rex()), 'pet.json': pet, 1: { name: 'Max' } };
      await check(await fromFiles(files, local), rex());
    });

    it.each<[string, Values]>([
      ['in the file of a schema', { 'pet.json': { ...pet, example: rex() } }],
      ['in a file of its own', { 'pet.json': { ...pet, example: { $ref: 'rex.json' } }, 'rex.json': rex() }],
      [
        'in a file of examples',
        { 'pet.json': { ...pet, example: { $ref: 'all.json#/rex' } }, 'all.json': { rex: rex() } },
      ],
    ])('stays as it is written %s', async (_, files) => {
      await check(await fromFiles({ 'openapi.json': api(version, { $ref: 'pet.json' }), ...files }, local), rex());
    });
  });

  it.each(['3.0.3', '2.0'])(
    'stays as it is written in %s when the schema in a file has the same example',
    async (version) => {
      const schema = { $ref: 'pet.json', example: rex() };
      await check(
        await fromFiles({ 'openapi.json': api(version, schema), 'pet.json': { ...pet, example: rex() } }, local),
        rex(),
      );
    },
  );

  it('is a file for a schema, whatever an example beside it holds', async () => {
    const schema = { ...pet, properties: { ...pet.properties, owner: { $ref: '1' } }, example: { $id: '1' } };
    const files = { 'openapi.json': api('3.0.3', { $ref: 'pet.json' }), 'pet.json': schema, 1: { title: 'Owner' } };
    const generator = await fromFiles(files, local);
    await check(generator, { $id: '1' });
    expect(await generator.generateTools()).toMatchObject([
      { outputSchema: { properties: { owner: { title: 'Owner' } } } },
    ]);
  });

  describe.each(['3.0.3', '3.1.0'])('that a pointer leads into, in %s', (version) => {
    const pets = { components: { examples: { rex: { value: rex() } } } };
    const load = (example: Values, files: Record<string, unknown> = { 'pet.json': pet }) =>
      fromFiles({ 'openapi.json': { ...api(version, { $ref: 'pet.json' }, example), ...pets }, ...files }, local);
    const twin = '#/components/examples/rex/value/owner/pets/0';

    it('has its reference there as it is written', async () => {
      await check(await load({ pet: { $ref: twin } }), { pet: { $ref: '1' } });
      await check(await load({ pet: { $ref: twin, note: 'again' } }), { pet: { $ref: '1', note: 'again' } });
    });

    it('has nothing to show of the reference itself', async () => {
      await expect(load({ pet: { $ref: `${twin}/$ref` } })).rejects.toMatchObject({
        context: { rule: 'missing-target' },
      });
    });
  });

  it('takes no number from a file of schemas, where one can have it as its name', async () => {
    const all = {
      $id: 'all',
      pet: { ...pet, properties: { ...pet.properties, age: { $ref: '12' } } },
      age: { $id: '12', type: 'integer' },
    };
    const files = { 'openapi.json': api('3.1.0', { $ref: 'all.json#/pet' }), 'all.json': all };
    const [tool] = await (await fromFiles(files, local)).generateTools();
    expect(tool.outputSchema).toMatchObject({ properties: { name: { type: 'string' }, age: { type: 'integer' } } });
  });

  it('takes no word from a file of schemas, where one can be called like a field', async () => {
    const value = { $id: 'value', type: 'object', properties: { name: { $ref: 'unit' } } };
    const all = { $id: 'https://api.example.com/all.json', value, default: { $id: 'unit', type: 'string' } };
    const files = { 'openapi.json': api('3.0.3', { $ref: 'all.json#/value' }), 'all.json': all };
    const [tool] = await (await fromFiles(files, local)).generateTools();
    expect(tool.outputSchema).toMatchObject({ properties: { name: { type: 'string' } } });
  });

  it('is a file when no object there has the name', async () => {
    const files = { 'openapi.json': api('3.0.3', { ...pet, example: { pet: { $ref: '1' } } }), 1: { name: 'Max' } };
    await check(await fromFiles(files, local), { pet: { name: 'Max' } });
    const { 'openapi.json': alone } = files;
    await expect((await OpenAPIToolGenerator.fromJSON(alone, local)).generateTools()).rejects.toMatchObject({
      context: { rule: 'file-error', reference: '1' },
    });
  });
});
