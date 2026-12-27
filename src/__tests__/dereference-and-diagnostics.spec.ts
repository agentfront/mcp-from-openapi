import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GenerationError, LoadError, ParseError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { buildHttpRequest } from '../request-builder';
import type { LoadOptions } from '../types';

const ok = { 200: { description: 'ok' } };

function objectSchema(propertyCount: number): Record<string, unknown> {
  return {
    type: 'object',
    properties: Object.fromEntries(Array.from({ length: propertyCount }, (_, index) => [`p${index}`, { type: 'string' }])),
  };
}

describe('the internal dereferencer resolves one target once, however its pointer is spelled', () => {
  it('shares one object for every spelling of a pointer', async () => {
    const spellings = ['#/components/schemas/Big', '#//components/schemas/Big', '#/components//schemas/Big/', '#components/schemas/Big'];
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.0.3',
      info: { title: 't', version: '1' },
      components: {
        schemas: { Big: objectSchema(10) },
        'x-unused': Object.fromEntries(spellings.map((ref, index) => [`s${index}`, { $ref: ref }])),
      },
      paths: {},
    });
    await generator.generateTools();
    const unused = (generator.getDocument().components as Record<string, Record<string, unknown>>)['x-unused'];
    expect(new Set(Object.values(unused)).size).toBe(1);
  });

  it('stays small for thousands of spellings', async () => {
    const spellings = Array.from({ length: 2000 }, (_, index) => `#${'/'.repeat(1 + (index % 40))}components${'/'.repeat(1 + Math.floor(index / 40))}schemas/Big`);
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.0.3',
      info: { title: 't', version: '1' },
      components: {
        schemas: { Big: objectSchema(5000) },
        'x-unused': Object.fromEntries(spellings.map((ref, index) => [`s${index}`, { $ref: ref }])),
      },
      paths: {},
    });
    const started = Date.now();
    await generator.generateTools();
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('the internal dereferencer puts the target itself in place of a $ref', () => {
  /** The parts of `x-parts`, dereferenced, and the tools */
  const dereferenced = async (parts: Record<string, unknown>, version = '3.0.3') => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      { openapi: version, info: { title: 't', version: '1' }, paths: { '/a': { get: { responses: ok } } }, 'x-parts': parts, 'x-empty': null },
      { validate: false },
    );
    expect(await generator.generateTools()).toHaveLength(1);
    return (generator.getDocument() as unknown as Record<string, any>)['x-parts'];
  };

  it('so a part of a target, and the end of a chain of references, is one object wherever it is named', async () => {
    const parts = await dereferenced({
      first: { $ref: '#/x-parts/second' },
      second: { $ref: '#/x-parts/whole' },
      whole: { part: { inner: { itself: { $ref: '#/x-parts/whole/part' } } } },
      part: { $ref: '#/x-parts/whole/part' },
      inner: { $ref: '#/x-parts/whole/part/inner' },
    });
    expect(parts.first).toBe(parts.whole);
    expect(parts.second).toBe(parts.whole);
    expect(parts.part).toBe(parts.whole.part);
    expect(parts.inner).toBe(parts.whole.part.inner);
    expect(parts.inner.itself).toBe(parts.part);
  });

  it('reads each pointer in the document as written, whichever reference comes first', async () => {
    const written: Array<[string, unknown]> = [
      // Beside a `$ref`: dropped from its place, but a pointer can lead there
      ['beside', { $ref: '#/x-parts/target', kept: { also: { $ref: '#/x-parts/target' } } }],
      ['target', { value: 1 }],
      ['toKept', { $ref: '#/x-parts/beside/kept' }],
      // Nothing is there as written: it goes on in what the other `$ref` leads to
      ['through', { $ref: '#/x-parts/beside/value' }],
    ];
    for (const entries of [written, [...written].reverse()]) {
      const parts = await dereferenced(Object.fromEntries(entries));
      expect(parts.beside).toBe(parts.target);
      expect(parts.toKept).toEqual({ also: { value: 1 } });
      expect(parts.toKept.also).toBe(parts.target);
      expect(parts.through).toBe(1);
    }
  });

  it('gives an empty object where a reference leads nowhere, never one all objects share', async () => {
    const parts = await dereferenced({
      a: { $ref: '#/x-parts/b' },
      b: { $ref: '#/x-parts/c' },
      c: { $ref: '#/x-parts/a' },
      itself: { $ref: '#/x-parts/itself' },
      intoTheCircle: { $ref: '#/x-parts/a' },
      missing: { $ref: '#/x-parts/nothing/here' },
      missingInAnother: { $ref: '#/x-parts/missing/here' },
      inTheCircle: { $ref: '#/x-parts/a/here' },
      empty: { $ref: '#/x-empty' },
      prototype: { $ref: '#/__proto__' },
      constructed: { $ref: '#/x-parts/constructor/prototype' },
    });
    for (const value of Object.values(parts)) expect(value).toEqual({});
    expect(parts.prototype).not.toBe(Object.prototype);
    expect(parts.constructed).not.toBe(Object.prototype);
  });

  it('puts a list or a value in place of a reference to one', async () => {
    const parts = await dereferenced({
      list: [{ $ref: '#/x-parts/entry' }, 2],
      entry: { value: 1 },
      a: { $ref: '#/x-parts/list' },
      b: { $ref: '#/x-parts/a' },
      second: { $ref: '#/x-parts/list/1' },
      text: { $ref: '#/info/title' },
    });
    expect(parts.list).toEqual([{ value: 1 }, 2]);
    expect(parts.a).toBe(parts.list);
    expect(parts.b).toBe(parts.list);
    expect(parts).toMatchObject({ second: 2, text: 't' });
  });

  it('reads a document whose root is a reference to a text as an empty one', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      { $ref: '#/info/title', openapi: '3.0.3', info: { title: 't', version: '1' }, paths: { '/a': { get: { responses: ok } } } },
      { validate: false },
    );
    expect(await generator.generateTools()).toEqual([]);
    const { valid, errors } = await generator.validate();
    expect([valid, errors?.[0].code]).toEqual([false, 'MISSING_OPENAPI_VERSION']);
  });

  it('describes a schema that contains itself once, in place as in a component', async () => {
    const node = (ref: string) => ({ type: 'object', properties: { value: { type: 'string' }, next: { $ref: ref } } });
    const outputOf = async (schema: unknown, schemas: Record<string, unknown> = {}) => {
      const generator = await OpenAPIToolGenerator.fromJSON({
        openapi: '3.0.3',
        info: { title: 't', version: '1' },
        paths: { '/a': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema } } } } } } },
        components: { schemas },
      });
      return (await generator.generateTools())[0].outputSchema;
    };
    const inPlace = await outputOf(node('#/paths/~1a/get/responses/200/content/application~1json/schema'));
    expect(inPlace).toMatchObject({ properties: { value: { type: 'string' }, next: {} } });
    expect(inPlace?.properties).toHaveProperty('next', {});
    const component = { Node: node('#/components/schemas/Node') };
    expect(await outputOf({ $ref: '#/components/schemas/Node' }, component)).toEqual(inPlace);
  });

  describe('with the texts beside it, in OpenAPI 3.1 and later', () => {
    /** The document with these `components`, dereferenced, and its only tool */
    const withComponents = async (components: Record<string, unknown>, more: Record<string, unknown> = {}, version = '3.1.0') => {
      const generator = await OpenAPIToolGenerator.fromJSON(
        { openapi: version, info: { title: 't', version: '1' }, paths: { '/a': { get: { responses: ok } } }, components, ...more },
        { validate: false },
      );
      const [tool, ...others] = await generator.generateTools();
      expect(others).toEqual([]);
      return { tool, document: generator.getDocument() as unknown as Record<string, any> };
    };

    it('in an object of its own, which holds the same objects as the target', async () => {
      const at = (name: string) => `#/components/schemas/${name}`;
      const written = {
        target: { description: 'The target', inner: { of: 'it' }, again: { $ref: at('second') } },
        first: { $ref: at('target'), description: 'The first' },
        second: { $ref: at('first'), title: 'The second' },
        plain: { $ref: at('first') },
        list: { $ref: at('two'), description: 'A list has no texts' },
        two: [1, 2],
        nowhere: { $ref: at('missing'), summary: 'What is missing' },
      };
      for (const entries of [Object.entries(written), Object.entries(written).reverse()]) {
        const parts = (await withComponents({ schemas: Object.fromEntries(entries) })).document['components'].schemas;
        expect(parts.target).toEqual({ ...written.target, again: parts.second });
        expect(parts.first).toEqual({ ...parts.target, description: 'The first' });
        expect(parts.second).toEqual({ ...parts.first, title: 'The second' });
        expect(parts.plain).toBe(parts.first);
        for (const part of [parts.first, parts.second]) expect(part.inner).toBe(parts.target.inner);
        // A circle still leads back to itself
        expect(parts.second.again).toBe(parts.second);
        expect(parts.list).toBe(parts.two);
        expect(parts.nowhere).toEqual({ summary: 'What is missing' });
      }
      const { document } = await withComponents({ schemas: written }, {}, '3.0.3');
      expect(document['components'].schemas.second).toMatchObject({ description: 'The target' });
    });

    it('and nothing else that stands there', async () => {
      const limit = { name: 'limit', in: 'query' };
      const parameters = { limit, here: { $ref: '#/components/parameters/limit', description: 'Here', required: true } };
      const { document } = await withComponents({ parameters });
      expect(document['components'].parameters.here).toEqual({ ...limit, description: 'Here' });
    });

    it('not where one is no text but one more name, or data', async () => {
      const text = { type: 'string' };
      const shared = {
        properties: { id: text },
        responses: { 200: { description: 'ok', content: { 'application/json': { schema: text } } } },
        content: { 'application/json': { schema: text } },
        list: [{ login: [] }],
        value: { name: 'Tom' },
      };
      const from = (name: keyof typeof shared) => ({ $ref: `#/components/x-shared/${name}`, description: 'Here' });
      const { document } = await withComponents(
        {
          'x-shared': shared,
          schemas: { A: { properties: from('properties'), default: from('value'), example: from('value') } },
          examples: { E: { value: from('value') } },
          callbacks: { C: from('content') },
          securitySchemes: { S: { type: 'oauth2', flows: { implicit: { scopes: from('value') } } } },
          'x-note': from('value'),
        },
        { paths: { '/a': { get: { responses: from('responses'), security: from('list') } }, '/b': { parameters: from('list') } } },
      );
      const { 'x-shared': read, schemas, examples, callbacks, securitySchemes, 'x-note': note } = document['components'];
      expect(read).toEqual(shared);
      expect(schemas.A).toEqual({ properties: read.properties, default: read.value, example: read.value });
      expect([examples.E.value, callbacks.C, note]).toEqual([read.value, read.content, read.value]);
      expect(securitySchemes.S.flows.implicit.scopes).toEqual(read.value);
      expect(document['paths']['/a'].get).toEqual({ responses: read.responses, security: read.list });
    });

    it('in an extension too, when a reference leads there from where OpenAPI reads', async () => {
      const { tool, document } = await withComponents(
        {},
        {
          paths: {
            '/a': { get: { responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/x-ext/Order' } } } } } } },
          },
          'x-ext': {
            Order: { type: 'object', properties: { total: { $ref: '#/x-ext/Amount', description: 'With tax' } } },
            Amount: { $ref: '#/x-ext/Money', title: 'Amount' },
            Money: { type: 'number', description: 'In euros' },
            Unused: { $ref: '#/x-ext/Money', description: 'Nobody reads this one' },
          },
        },
      );
      expect(tool.outputSchema?.properties).toEqual({ total: { type: 'number', title: 'Amount', description: 'With tax' } });
      expect(document['x-ext'].Unused).toEqual({ type: 'number', description: 'In euros' });
    });

    it('whatever another reference takes the schema for', async () => {
      const at = (name: string) => `#/components/schemas/${name}`;
      const described = (description: string) => ({ $ref: at('Text'), description });
      const right = {
        Address: { type: 'object', properties: { value: described('The value'), content: described('The content') } },
        Alias: described('The alias'),
        Text: { type: 'string', description: 'A text' },
      };
      // Each is a mistake: `properties`, `content` and `examples` are maps by names
      const wrong = {
        Person: { properties: { $ref: at('Address') } },
        Order: { properties: { $ref: at('Alias') } },
        Other: { example: { $ref: at('Address') }, patternProperties: { $ref: at('Address') } },
      };
      for (const schemas of [
        { ...right, ...wrong },
        { ...wrong, ...right },
      ]) {
        const read = (await withComponents({ schemas })).document['components'].schemas;
        const text = (description: string) => ({ type: 'string', description });
        expect(read.Address.properties).toEqual({ value: text('The value'), content: text('The content') });
        expect(read.Alias).toEqual(text('The alias'));
        expect(read.Person.properties).toBe(read.Address);
      }
    });

    it('also for a reference to the own URI of the document', async () => {
      const generator = await OpenAPIToolGenerator.fromJSON(
        {
          openapi: '3.2.0',
          $self: 'https://shop.example/openapi.json',
          info: { title: 't', version: '1' },
          paths: { '/a': { get: { responses: ok } } },
          components: { schemas: { A: { $ref: 'openapi.json#/components/schemas/B', title: 'A' }, B: { title: 'B', minimum: 1 } } },
        },
        { validate: false },
      );
      expect(await generator.generateTools()).toHaveLength(1);
      expect(generator.getDocument().components?.schemas).toEqual({ A: { title: 'A', minimum: 1 }, B: { title: 'B', minimum: 1 } });
    });

    it('up to a limit for what that copies', async () => {
      const wide = Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => [`x-${index}`, index]));
      const many = Array.from({ length: 1_001 }, () => ({ $ref: '#/components/schemas/Wide', description: 'Here' }));
      const load = (references: object[]) =>
        OpenAPIToolGenerator.fromJSON({
          openapi: '3.1.0',
          info: { title: 't', version: '1' },
          paths: { '/a': { get: { responses: ok } } },
          components: { schemas: { Wide: wide, References: { allOf: references } } },
        });
      expect(await (await load(many.slice(1))).generateTools()).toHaveLength(1);

      const reason = 'Its references are too complex: the titles and descriptions beside them copy more than 1000000 values';
      await expect((await load(many)).generateTools()).rejects.toMatchObject({
        name: 'ParseError',
        message: `Failed to dereference OpenAPI document: ${reason}`,
        context: { rule: 'too-complex' },
      });
      // Only the texts make it a limit: a plain reference copies nothing
      expect(await (await load(many.map(({ $ref }) => ({ $ref })))).generateTools()).toHaveLength(1);
    });
  });
});

describe('a tool has the extension of a schema as it is written', () => {
  const at = (name: string) => `#/components/schemas/${name}`;
  /** What the only tool of an API returns, the schema `name` of `schemas` */
  const outputOf = async (name: string, schemas: Record<string, unknown>) => {
    const content = { 'application/json': { schema: { $ref: at(name) } } };
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.1.0',
        info: { title: 't', version: '1' },
        paths: { '/a': { get: { responses: { 200: { description: 'ok', content } } } } },
        components: { schemas },
      },
      { validate: false },
    );
    const [tool] = await generator.generateTools();
    const { description: _, 'x-status-code': _code, 'x-content-type': _type, ...schema } = tool.outputSchema as any;
    return schema;
  };
  const text = { type: 'string' };

  it('though a reference uses it as a schema too', async () => {
    const item = { type: 'object', properties: { b: { $ref: at('B') } } };
    const order = { type: 'object', 'x-item': item, properties: { first: { $ref: at('Order/x-item') } } };
    const read = { type: 'object', properties: { b: text } };
    for (const schemas of [
      { Order: order, B: text },
      { B: text, First: { $ref: at('Order/x-item') }, Order: order },
    ]) {
      expect(await outputOf('Order', schemas)).toEqual({ ...order, properties: { first: read } });
    }
  });

  it('though a reference uses the schema as a map by names', async () => {
    const address = { type: 'object', 'x-kind': { $ref: at('B') }, properties: { street: { $ref: at('B') } } };
    const wrong = { Person: { properties: { $ref: at('Address') } } };
    for (const schemas of [
      { B: text, Address: address, ...wrong },
      { B: text, ...wrong, Address: address },
    ]) {
      expect(await outputOf('Address', schemas)).toEqual({ ...address, properties: { street: text } });
    }
  });

  it('though the schema stands in an extension too, of a Swagger 2.0 document', async () => {
    const page = { type: 'object', 'x-nullable': true, 'x-item': { $ref: '#/definitions/Item' } };
    const returning = (schema: object) => ({ get: { responses: { 200: { description: 'ok', schema } } } });
    const right = { '/a': returning({ $ref: '#/x-schemas/Page' }) };
    const wrong = { '/b': returning({ properties: { $ref: '#/x-schemas/Page' } }) };
    for (const paths of [
      { ...right, ...wrong },
      { ...wrong, ...right },
    ]) {
      const generator = await OpenAPIToolGenerator.fromJSON(
        {
          ...{ swagger: '2.0', info: { title: 't', version: '1' }, host: 'a.example', produces: ['application/json'] },
          ...{ paths, definitions: { Item: text }, 'x-schemas': { Page: page } },
        },
        { validate: false },
      );
      expect((await generator.generateTools())[0].outputSchema).toMatchObject({ 'x-item': page['x-item'] });
    }
  });
});

describe('a retrieval URI longer than the limit', () => {
  function deepDocument(depth: number, width: number): Record<string, unknown> {
    const root: Record<string, unknown> = {};
    let current = root;
    for (let level = 0; level < depth; level++) {
      const next: Record<string, unknown> = {};
      current['a'] = next;
      current = next;
    }
    for (let index = 0; index < width; index++) current[`k${index}`] = 1;
    return { openapi: '3.1.0', info: { title: 't', version: '1' }, paths: {}, 'x-data': root };
  }

  const longDirectory = path.join(os.tmpdir(), `long-uri-${process.pid}`, ...Array.from({ length: 4 }, (_, index) => `${index}${' '.repeat(190)}`));

  async function loadFromLongPath(document: Record<string, unknown>): Promise<OpenAPIToolGenerator> {
    fs.mkdirSync(longDirectory, { recursive: true });
    const file = path.join(longDirectory, 'openapi.json');
    fs.writeFileSync(file, JSON.stringify(document));
    return OpenAPIToolGenerator.fromFile(file);
  }

  afterAll(() => {
    fs.rmSync(path.join(os.tmpdir(), `long-uri-${process.pid}`), { recursive: true, force: true });
  });

  it('is searched for relative references in linear time', async () => {
    const generator = await loadFromLongPath(deepDocument(2000, 50000));
    expect(generator.getDiagnostics().map((diagnostic) => diagnostic.code)).toContain('BASE_URI_TOO_LONG');
    const started = Date.now();
    await generator.generateTools();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('still reports where a relative reference is', async () => {
    const document = deepDocument(3, 1);
    ((document['x-data'] as Record<string, Record<string, unknown>>)['a'] as Record<string, unknown>)['ref'] = {
      $ref: 'other.json',
    };
    const generator = await loadFromLongPath(document);
    const failure = await generator.generateTools().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ParseError);
    expect((failure as ParseError).context).toMatchObject({ rule: 'base-too-long', path: '/x-data/a/ref' });
  });

  it('a documentUri that becomes longer than the limit once parsed is refused', async () => {
    const document = { openapi: '3.0.3', info: { title: 't', version: '1' }, paths: {} };
    const documentUri = `https://example.com/openapi.yaml?${"'".repeat(2000)}`;
    await expect(OpenAPIToolGenerator.fromJSON(document, { documentUri })).rejects.toThrow(/at most 2048 characters/);
  });
});

describe('an operation that cannot become a tool leaves a diagnostic', () => {
  const document = (operation: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    openapi: '3.0.3',
    info: { title: 't', version: '1' },
    paths: { '/p': { get: { operationId: 'p', responses: ok, ...operation } } },
    ...extra,
  });

  it('records TOOL_GENERATION_FAILED for a tool that fails to build', async () => {
    // Read as absent, this `security` would make a tool that asks for no credential
    const secured = {
      security: { key: [] },
      components: { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Key' } } },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(document({}, secured), { validate: false });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(generator.generateTools()).resolves.toEqual([]);
    } finally {
      warn.mockRestore();
    }
    expect(generator.getDiagnostics()).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'TOOL_GENERATION_FAILED', path: '/paths/~1p/get' })]),
    );
  });

  it('a tags value that is not a list never aborts the whole run: a text is one tag', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.0.3',
      info: { title: 't', version: '1' },
      paths: { '/a': { get: { operationId: 'a', tags: 'x', responses: ok } }, '/b': { get: { operationId: 'b', tags: ['x'], responses: ok } } },
    });
    const tools = await generator.generateTools({ includeTags: ['x'] });
    expect(tools.map((tool) => tool.name)).toEqual(['a', 'b']);
  });

  it('generateTool throws library errors for a missing operation or document paths', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(document({}));
    await expect(generator.generateTool('/nope', 'get')).rejects.toThrow(GenerationError);
    const empty = await OpenAPIToolGenerator.fromJSON({ openapi: '3.0.3', info: { title: 't', version: '1' } }, { validate: false });
    await expect(empty.generateTool('/p', 'get')).rejects.toThrow(GenerationError);
  });

  it.each([
    ['fromJSON(null)', () => OpenAPIToolGenerator.fromJSON(null as never)],
    ['fromYAML("")', () => OpenAPIToolGenerator.fromYAML('')],
    ['fromYAML("~")', () => OpenAPIToolGenerator.fromYAML('~')],
  ])('%s is refused when loaded', async (_label, load) => {
    await expect(load()).rejects.toThrow(ParseError);
  });

  it('an empty file is refused when loaded', async () => {
    const file = path.join(os.tmpdir(), `empty-${process.pid}-${Date.now()}.yaml`);
    fs.writeFileSync(file, '');
    try {
      await expect(OpenAPIToolGenerator.fromFile(file)).rejects.toThrow(LoadError);
    } finally {
      fs.unlinkSync(file);
    }
  });
});

describe('a reference left unresolved makes no broken tool', () => {
  const external = 'https://elsewhere.example.test/c.yaml';
  const load = (operation: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.0.3',
        info: { title: 't', version: '1' },
        servers: [{ url: 'https://api.example.test' }],
        paths: { '/p/{id}': { get: { operationId: 'p', responses: ok, ...operation } } },
        ...extra,
      },
      { secureDefaults: true, validate: false },
    );
  const codes = (generator: OpenAPIToolGenerator) => generator.getDiagnostics().map((diagnostic) => diagnostic.code);

  it.each([
    ['an operation parameter', { parameters: [{ $ref: `${external}#/P` }] }],
    ['a request body', { requestBody: { $ref: `${external}#/B` } }],
  ])('skips the operation when %s is a reference', async (_label, operation) => {
    const generator = await load(operation);
    await expect(generator.generateTools()).resolves.toEqual([]);
    expect(codes(generator)).toContain('UNRESOLVED_REFERENCE');
  });

  it('skips the operation when a path-level parameter is a reference', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.0.3',
        info: { title: 't', version: '1' },
        paths: { '/p/{id}': { parameters: [{ $ref: `${external}#/P` }], get: { operationId: 'p', responses: ok } } },
      },
      { secureDefaults: true, validate: false },
    );
    await expect(generator.generateTools()).resolves.toEqual([]);
    expect(codes(generator)).toContain('UNRESOLVED_REFERENCE');
  });

  it('reports a response that is a reference and keeps the tool', async () => {
    const generator = await load({ responses: { 200: { $ref: `${external}#/R` } } });
    const tools = await generator.generateTools();
    expect(tools).toHaveLength(1);
    expect(codes(generator)).toContain('UNRESOLVED_REFERENCE');
  });

  it.each(['refd', '#/components/securitySchemes/refd'])(
    'a security scheme that is a reference cannot satisfy a requirement naming it as %s',
    async (key) => {
      const generator = await load(
        { security: [{ [key]: [] }] },
        { openapi: '3.2.0', components: { securitySchemes: { refd: { $ref: `${external}#/S` } } } },
      );
      await expect(generator.generateTools()).resolves.toEqual([]);
      expect(codes(generator)).toEqual(expect.arrayContaining(['UNRESOLVED_SECURITY_SCHEME', 'UNSATISFIABLE_SECURITY']));
    },
  );
});

describe('an unreadable reference is located whatever the document declares', () => {
  it.each<[string, Record<string, unknown>]>([
    ['3.0.3', {}],
    ['3.1.0', {}],
    ['3.2.0', {}],
    ['3.0.3', { $id: 'https://api.example.test/openapi.json' }],
    ['3.0.3', { $schema: 'https://json-schema.org/draft/2020-12/schema' }],
  ])('in a %s document with %p', async (openapi, extra) => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi,
        info: { title: 't', version: '1' },
        paths: {},
        components: { schemas: { A: { type: 'object' }, B: { $ref: 'https://elsewhere.example.test/b.json' } } },
        ...extra,
      },
      { refResolution: { allowedHosts: ['nothing.example'] } },
    );
    const result = await generator.validate();
    expect(result.errors?.map((error) => [error.code, error.path])).toEqual([
      ['UNREADABLE_REFERENCE', '/components/schemas/B'],
    ]);
  });

  it.each<[unknown, string | undefined, string | undefined]>([
    ['v1.json', 'https://api.example.test/specs/openapi.json', '/components/schemas/B'],
    [5, undefined, '/components/schemas/B'],
    ['v1.json', undefined, undefined],
  ])('with an $id of %p and a documentUri of %p, at %p', async (id, documentUri, path) => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.1.0',
        $id: id,
        info: { title: 't', version: '1' },
        paths: {},
        components: { schemas: { B: { $ref: 'https://elsewhere.example.test/b.json' } } },
      },
      { refResolution: { allowedHosts: ['nothing.example'] }, ...(documentUri && { documentUri }) },
    );
    const result = await generator.validate();
    expect(result.errors?.map((error) => [error.code, error.path])).toEqual([['UNREADABLE_REFERENCE', path]]);
  });
});

describe('with dereference: false, a reference that is no schema is read inside the document', () => {
  const unread = 'it names another document, and with dereference: false none is read';
  const item = { type: 'object', properties: { sku: { type: 'string' } } };
  const components = {
    parameters: {
      Limit: { name: 'limit', in: 'query', required: true, schema: { type: 'integer' } },
      Again: { $ref: '#/components/parameters/Limit' },
      'by/region': { name: 'region', in: 'header', schema: { type: 'string' } },
      Id: { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      Sort: { name: 'sort', in: 'query', schema: { $ref: '#/components/schemas/Sort' } },
      Key: { name: 'X-Key', in: 'header', schema: { type: 'string' } },
      A: { $ref: '#/components/parameters/B' },
      B: { $ref: '#/components/parameters/A' },
      Text: 'limit',
    },
    requestBodies: {
      Order: { required: true, description: 'The order', content: { 'application/json': { schema: item } } },
      Shared: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
    },
    responses: {
      Order: { description: 'The order', content: { 'application/json': { schema: item } } },
      Problem: { $ref: '#/components/responses/Error' },
      Error: {
        description: 'Failed',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
    schemas: { Order: item, Error: { type: 'object' }, Sort: { type: 'string', enum: ['asc', 'desc'] } },
    securitySchemes: {
      key: { $ref: '#/components/securitySchemes/realKey' },
      realKey: { type: 'apiKey', in: 'header', name: 'X-Key' },
    },
  };
  const load = (pathItem: object, options: LoadOptions = {}, extra: object = {}) =>
    OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.0.3',
        info: { title: 't', version: '1' },
        servers: [{ url: 'https://api.example.test' }],
        paths: { '/orders/{id}': pathItem },
        components,
        ...extra,
      },
      { dereference: false, ...options },
    );
  const found = (generator: OpenAPIToolGenerator) =>
    generator.getDiagnostics().map(({ code, path: at, message }) => [code, at, message]);
  const parameter = (name: string) => ({ $ref: `#/components/parameters/${name}` });
  const id = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };

  // Nothing of this may read another document
  let fetched: jest.SpyInstance;
  beforeEach(() => {
    fetched = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
  });
  afterEach(() => {
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });

  it('makes the tools dereferencing makes, for generateTools and generateTool', async () => {
    const pathItem = {
      parameters: [parameter('Id'), parameter('Limit')],
      get: {
        operationId: 'getOrder',
        parameters: [parameter('by~1region')],
        responses: { 200: { $ref: '#/components/responses/Order' } },
      },
      put: {
        operationId: 'putOrder',
        security: [{ key: [] }],
        requestBody: { $ref: '#/components/requestBodies/Order' },
        responses: { 204: { description: 'Stored' }, 404: { description: 'None' } },
      },
    };
    const generator = await load(pathItem);
    const tools = await generator.generateTools();
    const dereferenced = await load(pathItem, { dereference: true });

    expect(tools).toEqual(await dereferenced.generateTools());
    expect(tools).toEqual([
      await generator.generateTool('/orders/{id}', 'get'),
      await generator.generateTool('/orders/{id}', 'put'),
    ]);
    expect(generator.getDiagnostics()).toEqual([]);

    const [get, put] = tools;
    expect(get.outputSchema).toMatchObject({
      type: 'object',
      properties: { sku: { type: 'string' } },
      'x-status-code': 200,
    });
    expect(buildHttpRequest(get, { id: 'a', limit: 5, region: 'eu' })).toMatchObject({
      url: 'https://api.example.test/orders/a?limit=5',
      headers: { region: 'eu' },
    });
    const request = buildHttpRequest(put, { id: 'a', limit: 5, sku: 'x' }, { headers: { 'X-Key': 'secret' } });
    expect(request).toMatchObject({ url: 'https://api.example.test/orders/a?limit=5', body: '{"sku":"x"}' });
    expect(put.metadata.security).toMatchObject([{ scheme: 'key', type: 'apiKey', in: 'header', name: 'X-Key' }]);
  });

  describe('a media type, which OpenAPI 3.2 lets be a reference', () => {
    const media = (name: string) => ({ content: { 'application/json': { $ref: `#/components/mediaTypes/${name}` } } });
    const mediaTypes = {
      Order: { schema: item },
      Again: { $ref: '#/components/mediaTypes/Order' },
      Loop: { $ref: '#/components/mediaTypes/Loop' },
    };
    const extra = { openapi: '3.2.0', components: { ...components, mediaTypes } };
    const using = (name: string) => ({
      parameters: [id, { name: 'filter', in: 'query', ...media(name) }],
      post: {
        operationId: 'addOrder',
        requestBody: { required: true, ...media(name) },
        responses: { 200: { description: 'OK', ...media(name) } },
      },
    });

    it.each(['Order', 'Again'])('is read in a body, a response and a parameter (%s)', async (name) => {
      const generator = await load(using(name), {}, extra);
      const tools = await generator.generateTools();
      expect(tools).toEqual(await (await load(using(name), { dereference: true }, extra)).generateTools());
      expect(generator.getDiagnostics()).toEqual([]);
      expect(tools[0].inputSchema.properties).toMatchObject({ sku: { type: 'string' }, filter: { type: 'object' } });
      expect(tools[0].outputSchema).toMatchObject({ properties: { sku: { type: 'string' } } });
    });

    it('is reported, with what it costs the tool, when it cannot be read', async () => {
      const generator = await load(using('Loop'), {}, extra);
      const [tool] = await generator.generateTools();
      expect(Object.keys(tool.inputSchema.properties!)).toEqual(['id', 'filter']);
      expect(tool.outputSchema).toBeUndefined();
      const at = '/paths/~1orders~1{id}/post';
      expect(found(generator)).toEqual([
        ['INVALID_PARAMETER_CONTENT', '/paths/~1orders~1{id}/parameters/1', expect.stringContaining('not resolved')],
        [
          'UNRESOLVED_REFERENCE',
          `${at}/requestBody/content/application~1json`,
          expect.stringMatching(/lead round in a circle\); the tool takes no body input$/),
        ],
        [
          'UNRESOLVED_REFERENCE',
          `${at}/responses/200/content/application~1json`,
          expect.stringMatching(/lead round in a circle\); its schema is not read$/),
        ],
      ]);
    });
  });

  it('leaves the references of schemas and the loaded document as they are', async () => {
    const pathItem = {
      post: {
        operationId: 'addOrder',
        parameters: [id, parameter('Sort')],
        requestBody: { $ref: '#/components/requestBodies/Shared' },
        responses: { 200: { description: 'OK' }, 500: { $ref: '#/components/responses/Problem' } },
      },
    };
    const generator = await load(pathItem);
    const before = structuredClone(generator.getDocument());
    const [tool] = await generator.generateTools();

    expect(tool.inputSchema.properties).toMatchObject({
      sort: { $ref: '#/components/schemas/Sort', 'x-parameter-location': 'query' },
      body: { $ref: '#/components/schemas/Order', 'x-parameter-location': 'body' },
    });
    expect(JSON.stringify(tool.outputSchema)).toContain('"$ref":"#/components/schemas/Error"');
    expect(tool.metadata.responseStatusCodes).toEqual([200, 500]);
    expect(buildHttpRequest(tool, { id: 'a', sort: 'asc', body: { sku: 'x' } })).toMatchObject({
      url: 'https://api.example.test/orders/a?sort=asc',
      body: '{"sku":"x"}',
    });
    expect(generator.getDocument()).toEqual(before);
    expect(generator.getDocument().paths!['/orders/{id}']).toEqual(pathItem);
  });

  it('follows a reference to a reference, and one by the URI of the document', async () => {
    const documentUri = 'https://specs.example.test/shop/openapi.json';
    const uri = `${documentUri}#/components/parameters/by~1region`;
    const parameters = [id, parameter('Again'), { $ref: uri }, { $ref: 'openapi.json#/components/parameters/Sort' }];
    const generator = await load({ get: { operationId: 'a', parameters, responses: ok } }, { documentUri });
    const [tool] = await generator.generateTools();

    expect(tool.mapper.map(({ type, key }) => [type, key])).toEqual([
      ['path', 'id'],
      ['query', 'limit'],
      ['header', 'region'],
      ['query', 'sort'],
    ]);
    expect(generator.getDiagnostics()).toEqual([]);
  });

  it.each([
    [
      '#/components/parameters/None',
      'it names this document, but "#/components/parameters/None" points to nothing in it',
    ],
    [
      '#/components/parameters/toString',
      'it names this document, but "#/components/parameters/toString" points to nothing in it',
    ],
    ['#/components/parameters/A', 'the references lead round in a circle'],
    ['#/components/parameters/Text', 'it points to "limit", not to an object'],
    ['https://elsewhere.example.test/c.yaml#/P', unread],
    ['./c.yaml#/P', unread],
  ])('makes no tool of an operation whose parameter or body is %s, and says why', async ($ref, reason) => {
    const generator = await load(
      {
        parameters: [id],
        get: { parameters: [{ $ref }], responses: ok },
        post: { requestBody: { $ref }, responses: ok },
        delete: { responses: ok },
      },
      { validate: false },
    );
    const tools = await generator.generateTools();

    expect(tools.map((tool) => tool.metadata.method)).toEqual(['delete']);
    const at = '/paths/~1orders~1{id}';
    expect(found(generator)).toEqual([
      [
        'UNRESOLVED_REFERENCE',
        `${at}/get/parameters/0`,
        `GET /orders/{id}: a reference at "${at}/get/parameters/0" was not resolved (${reason}); the operation makes no tool`,
      ],
      [
        'UNRESOLVED_REFERENCE',
        `${at}/post/requestBody`,
        `POST /orders/{id}: a reference at "${at}/post/requestBody" was not resolved (${reason}); the operation makes no tool`,
      ],
    ]);
    await expect(generator.generateTool('/orders/{id}', 'get')).rejects.toThrow(GenerationError);
  });

  it('makes no tool of any operation of a path item whose parameter cannot be read', async () => {
    const pathItem = { parameters: [id, parameter('None')], get: { responses: ok }, post: { responses: ok } };
    const generator = await load(pathItem, { validate: false });

    await expect(generator.generateTools()).resolves.toEqual([]);
    expect(found(generator).map(([code, at]) => [code, at])).toEqual([
      ['UNRESOLVED_REFERENCE', '/paths/~1orders~1{id}/parameters/1'],
      ['UNRESOLVED_REFERENCE', '/paths/~1orders~1{id}/parameters/1'],
    ]);
  });

  it('keeps the tool when a response cannot be read, and says that it is ignored', async () => {
    const responses = { 200: { $ref: '#/components/responses/Order' }, 500: { $ref: '#/components/responses/None' } };
    const generator = await load({ get: { operationId: 'a', parameters: [id], responses } });
    const [tool] = await generator.generateTools();

    expect(tool.metadata.responseStatusCodes).toEqual([200]);
    expect(found(generator)).toEqual([
      [
        'UNRESOLVED_REFERENCE',
        '/paths/~1orders~1{id}/get/responses/500',
        'GET /orders/{id}: a reference at "/paths/~1orders~1{id}/get/responses/500" was not resolved (it names this ' +
          'document, but "#/components/responses/None" points to nothing in it); the response is ignored',
      ],
    ]);
  });

  it('reads the other fields as they are when they are no list or map', async () => {
    const generator = await load(
      { get: { parameters: 'junk', responses: 'junk' }, post: { responses: null } },
      { validate: false },
    );
    const dereferenced = await load(
      { get: { parameters: 'junk', responses: 'junk' }, post: { responses: null } },
      { validate: false, dereference: true },
    );
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await generator.generateTools()).toEqual(await dereferenced.generateTools());
    expect(generator.getDiagnostics()).toEqual(dereferenced.getDiagnostics());
    jest.mocked(console.warn).mockRestore();
  });

  it('drops a requirement whose scheme cannot be read, as dereferencing does', async () => {
    const securitySchemes = { ...components.securitySchemes, lost: { $ref: '#/components/securitySchemes/none' } };
    const generator = await load(
      {
        get: { operationId: 'only', parameters: [id], security: [{ lost: [] }], responses: ok },
        post: { operationId: 'other', parameters: [id], security: [{ lost: [] }, { key: [] }], responses: ok },
      },
      {},
      { components: { ...components, securitySchemes } },
    );
    const tools = await generator.generateTools();

    expect(tools.map((tool) => [tool.name, tool.metadata.security?.map(({ scheme }) => scheme)])).toEqual([
      ['other', ['key']],
    ]);
    expect(found(generator).map(([code, at]) => [code, at])).toEqual([
      ['UNRESOLVED_SECURITY_SCHEME', '/paths/~1orders~1{id}/get/security/0/lost'],
      ['UNSATISFIABLE_SECURITY', '/paths/~1orders~1{id}/get'],
      ['UNRESOLVED_SECURITY_SCHEME', '/paths/~1orders~1{id}/post/security/0/lost'],
    ]);
    expect(found(generator)[0][2]).toContain('points to nothing in it');
  });

  it('knows the header of a scheme that is a reference as one for a credential', async () => {
    const securitySchemes = { key: { $ref: '#/x-schemes/key' } };
    const generator = await load(
      { get: { operationId: 'a', parameters: [id, parameter('Key'), parameter('by~1region')], responses: ok } },
      {},
      {
        components: { ...components, securitySchemes },
        'x-schemes': { key: { type: 'apiKey', in: 'header', name: 'x-key' } },
      },
    );
    const [tool] = await generator.generateTools();

    expect(tool.inputSchema.properties).toMatchObject({ region: { 'x-mcp-header': 'region' } });
    expect(tool.inputSchema.properties!['X-Key']).not.toHaveProperty('x-mcp-header');
  });

  it('reads the references of a path item once for all its operations', async () => {
    const count = 2000;
    const parameters = Array.from({ length: 200 }, () => parameter('Again'));
    const notes = Object.fromEntries(Array.from({ length: count }, (_, index) => [`x-${index}`, index]));
    const additionalOperations = Object.fromEntries(
      Array.from({ length: 200 }, (_, index) => [`M${index}`, { operationId: `m${index}`, responses: ok }]),
    );
    const generator = await load(
      { parameters: [id, ...parameters], ...notes, additionalOperations },
      { validate: false },
      { openapi: '3.2.0' },
    );
    const started = performance.now();
    const tools = await generator.generateTools();

    expect(tools).toHaveLength(200);
    expect(tools[0].mapper.map(({ key }) => key)).toEqual(['id', 'limit']);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
