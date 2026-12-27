import { isRead, keysBelow, referencesOf, type Keys } from '../reference-places';

describe('what the keys of a value are', () => {
  /** What the keys at the end of `path` are, in a document that holds `value` there */
  const at = (path: string, value: unknown = {}): Keys =>
    path
      .split(' ')
      .reduce<Keys>((within, key, index, all) => keysBelow(within, key, index < all.length - 1 ? {} : value), 'fields');

  it.each<[Keys, string]>([
    ['fields', 'info'],
    ['fields', 'paths /pets'],
    ['fields', 'paths /pets get responses 200'],
    ['fields', 'paths /pets get responses 200 content application/json schema'],
    ['fields', 'paths /pets parameters 0'],
    ['fields', 'components schemas Pet items'],
    ['fields', 'components schemas Pet allOf 0'],
    // Names that say something else where they are keywords
    ['fields', 'components schemas default'],
    ['fields', 'components schemas Pet properties example'],
    ['fields', 'components schemas Pet properties x-id'],
    ['fields', 'components examples Tom'],
    ['names', 'paths'],
    ['names', 'components schemas Pet properties'],
    ['names', 'components schemas Pet properties properties properties'],
    ['names', 'components schemas Pet dependentRequired'],
    ['names', 'components securitySchemes login flows implicit scopes'],
    ['names', 'servers 0 variables'],
    ['names', 'paths /pets get responses 200 content application/json examples'],
    ['names', 'security 0'],
    ['names', 'components callbacks paid'],
    ['fields', 'components callbacks paid {$request.body#/url}'],
    ['maps', 'security'],
    ['maps', 'components callbacks'],
    ['data', 'components schemas Pet default'],
    ['data', 'components schemas Pet default properties'],
    ['data', 'components examples Tom value'],
    ['extension', 'x-shared'],
    ['extension', 'x-shared schemas Pet'],
    ['extension', 'components schemas Pet x-ui'],
  ])('%s at %s', (keys, path) => {
    expect(at(path)).toBe(keys);
    expect(isRead(keys)).toBe(!/data|extension/.test(keys));
  });

  it('data at the examples of a schema, which are a list', () => {
    expect(at('components schemas Pet examples', [{ name: 'Tom' }])).toBe('data');
  });
});

describe('the references of a document', () => {
  /** Where each pointer of `document` is read, and with which keys; `asked` are those whose targets were looked up */
  const read = (document: Record<string, unknown>) => {
    const asked: string[] = [];
    const { references, places, usedAs } = referencesOf({ document }, (_, ref) => {
      asked.push(ref);
      return ref
        .slice(2)
        .split('/')
        .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], document);
    });
    const used = places.map(({ key, keys, node, ref }) => [key, ref, keys, references.get(node)?.keys]);
    return {
      references,
      asked,
      used: Object.fromEntries(used.map(([key, ...rest]) => [key, rest])),
      usedAs: usedAs.map(({ key, keys, ref }) => [key, ref, keys]),
    };
  };

  it('are each followed once, with the keys of the place that is read', () => {
    const { asked, used } = read({
      'x-ext': {
        alias: { $ref: '#/x-ext/pet' },
        pet: { properties: { owner: { $ref: '#/x-ext/person' } }, default: { inDefault: { $ref: '#/x-ext/person' } } },
        person: { 'x-ui': { $ref: '#/x-ext/ui' } },
        unused: { properties: { inUnused: { $ref: '#/x-ext/person' } } },
        ui: {},
      },
      components: { schemas: { Pet: { $ref: '#/x-ext/alias', beside: { inBeside: { $ref: '#/x-ext/ui' } } } } },
    });
    expect(used).toEqual({
      Pet: ['#/x-ext/alias', 'fields', 'fields'],
      // It stands in an extension, and is used as a schema
      alias: ['#/x-ext/pet', 'extension', 'fields'],
      owner: ['#/x-ext/person', 'fields', 'fields'],
      inBeside: ['#/x-ext/ui', 'fields', 'fields'],
      inDefault: ['#/x-ext/person', 'data', 'data'],
      'x-ui': ['#/x-ext/ui', 'extension', 'extension'],
      inUnused: ['#/x-ext/person', 'extension', 'extension'],
    });
    expect(asked).toHaveLength(7);
  });

  it('are read as what they are for OpenAPI, whatever leads there first', () => {
    const alias = { $ref: '#/x-ext/pet', title: 'A pet' };
    const uses = {
      'x-first': { ofExtension: { $ref: '#/x-ext/alias' } },
      get: { schema: { items: { $ref: '#/x-ext/alias' }, default: { ofData: { $ref: '#/x-ext/alias' } } } },
      'x-last': { ofExtensionToo: { $ref: '#/x-ext/alias' } },
    };
    const ext = { alias, pet: { ui: { $ref: '#/x-ext/ui' } }, ui: {} };
    for (const document of [
      { ...uses, 'x-ext': ext },
      { 'x-ext': ext, ...uses },
    ]) {
      const { used } = read(document);
      expect(used).toEqual({
        alias: ['#/x-ext/pet', 'extension', 'fields'],
        ofExtension: ['#/x-ext/alias', 'extension', 'extension'],
        items: ['#/x-ext/alias', 'fields', 'fields'],
        ofData: ['#/x-ext/alias', 'data', 'data'],
        ofExtensionToo: ['#/x-ext/alias', 'extension', 'extension'],
        ui: ['#/x-ext/ui', 'fields', 'fields'],
      });
    }
  });

  it('are read as what they are where they stand, whatever a reference takes that for', () => {
    const address = { properties: { value: { $ref: '#/b' } }, 'x-kind': { $ref: '#/b' } };
    const person = { properties: { $ref: '#/components/schemas/Address' } };
    for (const schemas of [
      { Address: address, Person: person },
      { Person: person, Address: address },
    ]) {
      const { asked, used, usedAs } = read({ components: { schemas }, b: {} });
      expect(used['value']).toEqual(['#/b', 'fields', 'fields']);
      expect(used['x-kind']).toEqual(['#/b', 'extension', expect.anything()]);
      // A map by names of these keys has a schema `x-kind`, and one of the name `properties`, where `value` is data
      expect(usedAs).toEqual([
        ['x-kind', '#/b', 'fields'],
        ['value', '#/b', 'data'],
      ]);
      // Each `$ref` is still followed once
      expect(asked).toHaveLength(3);
    }
  });

  it('are the fields of an object in an extension, though a reference takes them for names, whichever is first', () => {
    const right = { a: { schema: { $ref: '#/x-page' } } };
    const wrong = { b: { properties: { $ref: '#/x-page' } } };
    for (const document of [
      { ...right, ...wrong },
      { ...wrong, ...right },
    ]) {
      const { used, usedAs } = read({ ...document, 'x-page': { default: { $ref: '#/c' } }, c: {} });
      expect(used['default']).toEqual(['#/c', 'data', expect.anything()]);
      expect(usedAs).toEqual([['default', '#/c', 'fields']]);
    }
  });

  it('are the ones of an extension where data leads into it too', () => {
    const extension = { 'x-ui': { of: { $ref: '#/ui' } }, ui: {} };
    const example = { example: { $ref: '#/x-ui' } };
    for (const document of [
      { ...extension, ...example },
      { ...example, ...extension },
    ]) {
      expect(read(document).used).toEqual({
        of: ['#/ui', 'extension', 'extension'],
        example: ['#/x-ui', 'data', 'data'],
      });
    }
  });

  it('can lead round in a circle, to nothing, or to a value that is no object', () => {
    const { references, used } = read({
      a: { $ref: '#/b' },
      b: { $ref: '#/a' },
      nothing: { $ref: '#/missing' },
      text: { $ref: '#/title' },
      list: [{ $ref: '#/list' }],
      noReference: { $ref: 5 },
      empty: null,
      title: 't',
    });
    expect(Object.keys(used)).toHaveLength(5);
    expect([...references.values()].map(({ target }) => target)).toEqual(expect.arrayContaining([undefined, 't']));
  });

  it('can be the document itself', () => {
    const document = { $ref: '#/other', other: { openapi: '3.1.0' } };
    const { places } = referencesOf({ document }, () => document.other);
    expect(places).toEqual([
      { container: { document }, key: 'document', keys: 'fields', node: document, ref: '#/other' },
    ]);
  });
});
