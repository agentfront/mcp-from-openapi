import {
  InvalidDocumentError,
  MissingTargetError,
  ReferencedDocuments,
  entryAddress,
  isContainer,
  resolveAddress,
  type DocumentRequest,
} from '../referenced-documents';
import { onWindows } from './helpers/on-windows';

type Values = Record<string, unknown>;

/** Reads documents from `files`, by their address, and remembers what it was asked for */
const readerOf = (files: Record<string, unknown>) => {
  const requests: DocumentRequest[] = [];
  const read = async (request: DocumentRequest): Promise<string | Uint8Array> => {
    requests.push(request);
    if (!(request.url in files)) throw new Error(`no ${request.url}`);
    const file = files[request.url];
    return typeof file === 'string' || file instanceof Uint8Array ? file : JSON.stringify(file);
  };
  return { requests, read, urls: () => requests.map(({ url }) => url) };
};

const load = async (root: object, files: Record<string, unknown> = {}, address = '/api/openapi.json') => {
  const reader = readerOf(files);
  const visited: unknown[] = [];
  const documents = new ReferencedDocuments(reader.read, (document) => visited.push(document));
  await documents.load(root, address);
  return { documents, visited, ...reader };
};

describe('resolveAddress', () => {
  it.each([
    ['/api/openapi.json', 'pet.json', '/api/pet.json'],
    ['/api/openapi.json', '../pet.json#/Pet', '/pet.json#/Pet'],
    ['/api/openapi.json#/a/b', 'pet.json', '/api/pet.json'],
    ['/api/openapi.json', 'https://a.example/x.json?v=1#/y', 'https://a.example/x.json?v=1#/y'],
    ['https://a.example/b/c.json', 'd.json', 'https://a.example/b/d.json'],
    ['https://a.example/b/c.json', '/d.json', 'https://a.example/d.json'],
    ['https://a.example/b/c.json', '//b.example/d.json', 'https://b.example/d.json'],
    ['/api/openapi.json', 'file:///srv/a.json', 'file:///srv/a.json'],
    // The separators of Windows, but not in a query or a fragment
    ['C:\\api\\openapi.json', 'x.json', 'c:/api/x.json'],
    ['/api/openapi.json', 'schemas\\pet.json', '/api/schemas/pet.json'],
    ['/api/openapi.json', 'schemas\\pet.json?a\\b#/c\\d', '/api/schemas/pet.json?a\\b#/c\\d'],
    // The name of a file or a key can end with a space
    ['/api/openapi.json', 'pet.json#/a ', '/api/pet.json#/a '],
    ['https://a.example/b.json', 'c.json#/a  ', 'https://a.example/c.json#/a  '],
  ])('of %p and %p is %p', (base, reference, address) => {
    expect(resolveAddress(base, reference)).toBe(address);
  });
});

describe('entryAddress', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['/work', undefined, '/work/'],
    ['/work', '/srv/my api.json', '/srv/my%20api.json'],
    // A path has no query and no fragment
    ['/work', '/srv/what?.json', '/srv/what%3F.json'],
    ['/work', '/srv/c#.json', '/srv/c%23.json'],
    ['/work', '/srv/50%.json', '/srv/50%25.json'],
    ['/work', 'https://a.example/b.json?c=d', 'https://a.example/b.json?c=d'],
    ['/', undefined, '/'],
    // Neither has the working directory
    ['/what? #1', undefined, '/what%3F%20%231/'],
    ['/50%41', 'api.json', '/50%2541/api.json'],
    ['/a\\b', '/srv/c\\d.json', '/srv/c%5Cd.json'],
  ])('in the working directory %p, of %p is %p', (directory, root, address) => {
    jest.spyOn(process, 'cwd').mockReturnValue(directory);
    expect(entryAddress(root)).toBe(address);
  });

  it('reads the separators of Windows there', () =>
    onWindows('C:\\api\\#1', () => {
      expect(entryAddress()).toBe('c:/api/%231/');
      expect(entryAddress('C:\\srv\\api.json')).toBe('c:/srv/api.json');
    }));
});

describe('ReferencedDocuments', () => {
  it('reads each document once, in the order of the references, and those that they need', async () => {
    const root = { a: { $ref: 'b.json#/x' }, b: [{ $ref: './c.json' }, { $ref: 'b.json#/y' }], c: { $ref: 'openapi.json#/a' } };
    const b = { x: { $ref: 'sub/d.json' }, y: { $ref: 'openapi.json#/a' } };
    const files = { '/api/b.json': b, '/api/c.json': { $ref: '#/z', z: 1 }, '/api/sub/d.json': { $ref: '../c.json#/z' } };
    const { urls, visited, requests } = await load(root, files);
    expect(urls()).toEqual(['/api/b.json', '/api/c.json', '/api/sub/d.json']);
    expect(visited).toEqual(Object.values(files));
    expect(requests.map(({ keys, ...request }) => ({ ...request, keys: keys() }))).toEqual([
      { url: '/api/b.json', reference: 'b.json', baseUrl: '/api/openapi.json', isInEntry: true, keys: ['a'] },
      { url: '/api/c.json', reference: './c.json', baseUrl: '/api/openapi.json', isInEntry: true, keys: ['b', '0'] },
      { url: '/api/sub/d.json', reference: 'sub/d.json', baseUrl: '/api/b.json', isInEntry: false, keys: ['x'] },
    ]);
  });

  it('fails with the first document that cannot be read, and reads no document for the others', async () => {
    const root = [{ $ref: 'a.json' }, { $ref: 'none.json' }, { $ref: 'b.json' }];
    const files = { '/api/a.json': {}, '/api/b.json': { $ref: 'c.json' } };
    const { read, urls } = readerOf(files);
    const documents = new ReferencedDocuments(read, () => undefined);
    await expect(documents.load(root, '/api/openapi.json')).rejects.toThrow('no /api/none.json');
    expect(urls()).toEqual(['/api/a.json', '/api/none.json', '/api/b.json']);
  });

  it('refuses a local file for a document from the network, unless a schema has that name', async () => {
    const address = 'https://a.example/openapi.json';
    await expect(load({ $ref: 'file:///etc/passwd' }, {}, address)).rejects.toThrow(
      `Cannot resolve local file "file:///etc/passwd" from remote schema "${address}"`,
    );
    // Also one whose address is not used
    const unnamed = new ReferencedDocuments(async () => '1', () => undefined);
    await expect(unnamed.load({ $ref: 'file:///etc/passwd' }, '/api/', true)).rejects.toThrow(
      'Cannot resolve local file "file:///etc/passwd" from a remote schema',
    );
    const named = { openapi: '3.1.0', a: { $ref: 'file:///named.json' }, b: { $id: 'file:///named.json' } };
    const { urls } = await load(named, {}, address);
    expect(urls()).toEqual([]);
  });

  describe('follows', () => {
    it.each<[unknown, boolean, boolean]>([
      [{ $ref: '#/a' }, true, true],
      [{ $ref: '#' }, true, true],
      [{ $ref: '#%2Fa' }, true, true],
      [{ $ref: '#name' }, false, false],
      [{ $ref: '' }, false, false],
      [{ $ref: 'a.json' }, true, false],
      [{ $ref: { type: 'string' } }, false, false],
      [{ a: 1 }, false, false],
      ['#/a', false, false],
      [null, false, false],
    ])('%p: %p, and %p when nothing else is read', (value, withOthers, alone) => {
      const visit = () => undefined;
      const reading = new ReferencedDocuments(async () => '', visit);
      const notReading = new ReferencedDocuments(undefined, visit);
      expect(reading.isFollowed(value)).toBe(withOthers);
      expect(notReading.isFollowed(value)).toBe(alone);
    });
  });

  describe('says where a reference leads', () => {
    it('in its own document and in others', async () => {
      const root = { a: { $ref: '#/b%20c/0' }, b: { $ref: 'b.json#/x~1y' }, c: { $ref: 'b.json' } };
      const { documents } = await load(root, { '/api/b.json': { 'x/y': 1 } });
      expect(documents.routeOf(root.a)).toEqual({
        value: root,
        tokens: ['b c', '0'],
        fragment: '/b c/0',
        address: '/api/openapi.json#/b%20c/0',
      });
      expect(documents.routeOf(root.b)).toMatchObject({ value: { 'x/y': 1 }, tokens: ['x/y'] });
      expect(documents.routeOf(root.c)).toMatchObject({ value: { 'x/y': 1 }, tokens: [], fragment: '' });
    });

    it('and fails for a text that is no pointer', async () => {
      const root = { a: { $ref: 'b.json#name%20' }, b: { $ref: 'b.json#50%' } };
      const { documents } = await load(root, { '/api/b.json': {} });
      const pointers = 'Pointers must begin with "#/"';
      expect(() => documents.routeOf(root.a)).toThrow(MissingTargetError);
      expect(() => documents.routeOf(root.a)).toThrow(`Invalid $ref pointer "name ". ${pointers}`);
      expect(() => documents.routeOf(root.b)).toThrow(`Invalid $ref pointer "50%". ${pointers}`);
    });

    it('also for a copy, which can hold a `$ref` or not', async () => {
      const root = { a: { $ref: 'b.json' }, b: {} };
      const { documents } = await load(root, { '/api/b.json': 1 });
      const [copy, other] = [{ ...root.a }, { $ref: '#/b' }];
      documents.copied(copy, root.a);
      documents.copied(other, root.b);
      expect(documents.routeOf(copy).value).toBe(1);
      expect(() => documents.routeOf(other)).toThrow();
    });
  });

  describe('with the ids of schemas', () => {
    const pet = { type: 'object' };

    it('reads a reference below an `$id` relative to it, in a document that has such', async () => {
      const root = {
        openapi: '3.1.0',
        a: { $id: 'https://ids.example/a/b.json', x: { $ref: '#/$defs/pet' }, y: { $ref: 'c.json' }, $defs: { pet } },
        b: { $ref: 'https://ids.example/a/b.json#/$defs/pet' },
      };
      const { documents, urls, requests } = await load(root, { 'https://ids.example/a/c.json': {} });
      expect(urls()).toEqual(['https://ids.example/a/c.json']);
      expect(requests[0].baseUrl).toBe('https://ids.example/a/b.json');
      expect(documents.routeOf(root.a.x)).toMatchObject({ value: root.a, tokens: ['$defs', 'pet'] });
      expect(documents.routeOf(root.b)).toMatchObject({ value: root.a, tokens: ['$defs', 'pet'] });
    });

    it('reads it relative to the document in any other', async () => {
      const root = { openapi: '3.0.3', a: { $id: 'https://ids.example/a/b.json', x: { $ref: 'c.json' } } };
      expect((await load(root, { '/api/c.json': {} })).urls()).toEqual(['/api/c.json']);
    });

    it.each<[string, Values, string]>([
      ['`id` in draft-04', { $schema: 'http://json-schema.org/draft-04/schema#' }, 'https://ids.example/id/'],
      ['`$id` in draft-07', { $schema: 'http://json-schema.org/draft-07/schema#' }, 'https://ids.example/$id/'],
      ['`$id` in 2020-12', { $schema: 'https://json-schema.org/draft/2020-12/schema' }, 'https://ids.example/$id/'],
      ['`$id` with another `$schema`', { $id: 'https://ids.example/', $schema: 'my' }, 'https://ids.example/$id/'],
    ])('%s', async (_name, root, base) => {
      const schema = { id: 'https://ids.example/id/', $id: 'https://ids.example/$id/', x: { $ref: 'a.json' } };
      expect((await load({ ...root, schema }, { [`${base}a.json`]: {} })).urls()).toEqual([`${base}a.json`]);
    });

    it('goes back to `$id` below a schema that says so', async () => {
      const inner = { $schema: 'http://json-schema.org/draft-07/schema#', id: 'x/', $id: 'y/', a: { $ref: 'a.json' } };
      const root = { $schema: 'http://json-schema.org/draft-04/schema#', id: 'https://ids.example/', inner };
      const openapi = { ...inner, $schema: undefined, openapi: '3.1.0' };
      for (const one of [inner, openapi]) {
        const { urls } = await load({ ...root, inner: one }, { 'https://ids.example/y/a.json': {} });
        expect(urls()).toEqual(['https://ids.example/y/a.json']);
      }
    });

    it('takes the first schema with an address, and a document before any', async () => {
      const [first, second] = [{ $id: 'https://ids.example/a' }, { $id: 'https://ids.example/a', x: 1 }];
      const root = { openapi: '3.1.0', first, second, own: { $id: '/api/openapi.json' }, a: { $ref: 'https://ids.example/a' }, b: { $ref: '#' } };
      const { documents } = await load(root);
      expect(documents.routeOf(root.a).value).toBe(first);
      expect(documents.routeOf(root.b).value).toBe(root);
    });

    it('takes one from the document of the reference only, in whatever order the documents are read', async () => {
      const ids = 'https://ids.example/pet.json';
      const named = { openapi: '3.1.0', pet: { $id: ids, title: 'named' }, use: { $ref: ids } };
      const other = { use: { $ref: `${ids}#/title` } };
      const files = { '/api/named.json': named, '/api/other.json': other, [ids]: { title: 'read' } };
      for (const names of [['named.json', 'other.json'], ['other.json', 'named.json']]) {
        const { documents, visited } = await load(names.map(($ref) => ({ $ref })), files);
        const uses = visited.flatMap((document) => ('use' in (document as Values) ? [(document as typeof other).use] : []));
        expect(uses).toHaveLength(2);
        const [ofNamed, ofOther] = names[0] === 'named.json' ? uses : uses.reverse();
        expect(documents.routeOf(ofNamed).value).toMatchObject({ title: 'named' });
        expect(documents.routeOf(ofNamed).address).not.toBe(ids);
        expect(documents.routeOf(ofOther)).toMatchObject({ value: { title: 'read' }, address: `${ids}#/title` });
      }
      const alone = await load({ $ref: 'named.json' }, files);
      expect(alone.urls()).toEqual(['/api/named.json']);
    });

    it('ignores one that is empty or no text', async () => {
      const root = { openapi: '3.1.0', a: { $id: '', x: { $ref: 'a.json' } }, b: { $id: 5, x: { $ref: 'b.json' } } };
      expect((await load(root, { '/api/a.json': {}, '/api/b.json': {} })).urls()).toEqual(['/api/a.json', '/api/b.json']);
    });
  });

  describe('reads', () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    const valueOf = async (name: string, content: string | Uint8Array): Promise<unknown> => {
      const root = { $ref: name };
      return (await load(root, { [`/api/${name}`]: content })).documents.routeOf(root).value;
    };

    it.each<[string, string, string | Uint8Array, unknown]>([
      ['JSON', 'a.json', '{ "a": 1 }', { a: 1 }],
      ['JSON as bytes with a mark in front', 'a.json', bytes('\ufeff{ "a": 1 }'), { a: 1 }],
      ['JSON with a mark in front', 'a.json', '\ufeff{ "a": 1 }', { a: 1 }],
      ['YAML that is called JSON', 'a.json', 'a: 1', { a: 1 }],
      ['YAML', 'a.yaml', 'a: 1\nb: yes\nc: 2024-01-31', { a: 1, b: 'yes', c: '2024-01-31' }],
      ['YAML in capitals', 'A.YML', 'a: 1', { a: 1 }],
      ['YAML with a query', 'a.yaml?v=2', 'a: 1', { a: 1 }],
      ['JSON without a name for it', 'a', '{ "a": 1 }', { a: 1 }],
      ['YAML without a name for it', 'v1.2/a', 'a: 1', { a: 1 }],
      ['a text that is neither', 'a.tmpl', '{ a: ] }', '{ a: ] }'],
      ['a text', 'a.md', 'a: 1', 'a: 1'],
      ['a text as bytes', 'a.txt', bytes('a: 1'), 'a: 1'],
      ['an image', 'a.png', bytes('a: 1'), bytes('a: 1')],
      ['an image that came as text', 'a.png', 'a: 1', { a: 1 }],
      ['nothing', 'a.yaml', ' \n', undefined],
    ])('%s', async (_name, name, content, value) => {
      expect(await valueOf(name, content)).toEqual(value);
    });

    it('fails for a document that is neither JSON nor YAML', async () => {
      const failure = valueOf('a.json', '{ a: ] }');
      await expect(failure).rejects.toThrow(InvalidDocumentError);
      await expect(failure).rejects.toThrow(/^Error parsing \/api\/a\.json: .* at line 1, column 6$/);
    });

    it('hands on an error that is not about the text', async () => {
      jest.spyOn(TextDecoder.prototype, 'decode').mockReturnValueOnce({ trim: () => 'x' } as never);
      await expect(valueOf('a.yaml', bytes('a: 1'))).rejects.toThrow(TypeError);
    });
  });

  describe('has limits', () => {
    const complex = (reason: string) => expect.objectContaining({ name: 'ReferenceLimitError', message: expect.stringContaining(reason) });

    it('for the host a reference or an `$id` names', async () => {
      const refOf = (host: number) => ({ $ref: `https://${'h'.repeat(host)}:65535/a.json` });
      await expect(load(refOf(253))).rejects.toThrow(/^no https/);
      const reason = 'a $ref or $id names a host of more than 253 characters';
      await expect(load(refOf(254))).rejects.toEqual(complex(reason));
      const root = { openapi: '3.1.0', a: { $id: `https://${'h'.repeat(254)}/` } };
      await expect(load(root)).rejects.toEqual(complex(reason));
      // Nothing is read from it
      const documents = new ReferencedDocuments(undefined, () => undefined);
      await expect(documents.load(root, '/a.json')).resolves.toBeUndefined();
    });

    it('for the characters of one address', async () => {
      const below = (length: number) => ({ openapi: '3.1.0', a: { $id: `/${'a'.repeat(length - 1)}`, b: { $id: '#b' } } });
      await expect(load(below(14_000))).resolves.toBeDefined();
      await expect(load(below(14_001))).rejects.toEqual(complex('an address of more than 14000 characters'));
    });

    it('for the characters of all of them, which grow with the documents', async () => {
      const ids = (length: number) => Array.from({ length }, () => ({ $id: 'a' }));
      const base = `/${'a'.repeat(9_998)}/`;
      const root = { openapi: '3.1.0', a: { $id: base, ids: ids(4_990) } };
      await expect(load(root)).resolves.toBeDefined();
      root.a.ids.push(...ids(20));
      await expect(load(root)).rejects.toEqual(complex('are too long together'));
      const other = { $ref: `b.yaml` };
      const files = { '/api/b.yaml': `# ${'c'.repeat(100_000)}\n${JSON.stringify(root)}` };
      await expect(load(other, files)).resolves.toBeDefined();
    });
  });
});

describe('isContainer', () => {
  const bytes = new Uint8Array(1);
  it.each<[unknown, boolean]>([[{}, true], [[], true], [bytes, false], [null, false], ['a', false]])(
    '%p: %p',
    (value, expected) => {
      expect(isContainer(value)).toBe(expected);
    },
  );
});
