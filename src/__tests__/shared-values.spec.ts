import { detectSpecVersion, resolveOperationLayout } from 'openapi-spec';
import { ParseError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { MAX_REPEATED_VALUES } from '../json-copy';
import { assertBoundedOperations } from '../shared-values';

type Values = Record<string, unknown>;
const list = <T>(length: number, value: (index: number) => T): T[] =>
  Array.from({ length }, (_, index) => value(index));
const map = <T>(length: number, value: (index: number) => T, name = '/p'): Record<string, T> =>
  Object.fromEntries(list(length, (index) => [name + index, value(index)]));

const document = (more: Values, openapi = '3.2.0') => ({ openapi, info: { title: 'Shop', version: '1' }, ...more });
const responses = { 200: { description: 'ok' } };

describe('assertBoundedOperations', () => {
  const check = (more: Values, generating = true, maxSchemaNodes?: number): void => {
    const shared = document(more) as never;
    const layout = resolveOperationLayout(detectSpecVersion(shared));
    assertBoundedOperations(shared, layout, (value) => value, generating, maxSchemaNodes);
  };
  /** `uses` paths that all have the same `pathItem` */
  const sharedBy = (uses: number, pathItem: unknown) => ({ paths: map(uses, () => pathItem) });
  /** A path item that counts as `size` values: 50 for its operation, one for the member of it, the rest for its entries */
  const pathItemOf = (size: number) => ({ get: { responses: map(size - 51, () => ({}), 'k') } });

  it.each([true, false])('accepts exactly the limit and refuses one use more (making tools: %s)', (generating) => {
    const uses = MAX_REPEATED_VALUES / 1000;
    expect(() => check(sharedBy(uses + 1, pathItemOf(1000)), generating)).not.toThrow();
    expect(() => check(sharedBy(uses + 2, pathItemOf(1000)), generating)).toThrow(ParseError);
  });

  it('counts a shared object only when it holds more than 100 values', () => {
    expect(() => check(sharedBy(6000, pathItemOf(100)))).not.toThrow();
    expect(() => check(sharedBy(6000, pathItemOf(101)))).toThrow(ParseError);
  });

  it('does not count what each operation has for itself', () => {
    expect(() => check({ paths: map(1000, () => pathItemOf(1000)) })).not.toThrow();
  });

  const many = map(1000, () => ({}), 'k');
  const names = list(1000, () => 'n'.repeat(97));
  const long = 'n'.repeat(100_000);
  const media = (more: Values) => ({ 'multipart/form-data': more });
  const parameter = (more: Values) => ({ parameters: [{ name: 'p', in: 'query', ...more }] });
  const body = (more: Values) => ({ requestBody: { content: media(more) } });
  const response = (more: Values) => ({ responses: { 200: more } });

  it.each<[string, Values]>([
    ['its members', many],
    ['its name', { operationId: long }],
    ['its tags', { tags: names }],
    ['tags that are no names', { tags: list(1000, () => 0) }],
    ['a tag that is a map', { tags: [many] }],
    ['its documentation', { externalDocs: many }],
    ['what it says for tools', { 'x-mcp': { meta: many } }],
    ['the icons of its tool', { 'x-mcp': { icons: list(1000, () => ({})) } }],
    ['the name of its tool', { 'x-mcp': { name: long } }],
    ['the name Speakeasy gives its tool', { 'x-speakeasy-mcp': { name: long } }],
    ['what it says for FrontMCP', { 'x-frontmcp': { meta: { deeper: [many] } } }],
    ['its parameters', { parameters: list(1000, () => ({})) }],
    ['the name of a parameter', parameter({ name: long })],
    ['the location of a parameter', parameter({ in: long })],
    ['the media types of a parameter', parameter({ content: many })],
    ['the media types of its request body', { requestBody: { content: many } }],
    ['the name of a media type', { requestBody: { content: { [long]: {} } } }],
    ['the encoding of its request body', body({ encoding: many })],
    ['the headers of an encoding', body({ encoding: { a: { headers: many } } })],
    ['its responses', { responses: many }],
    ['the media types of a response', response({ content: many })],
    ['its servers', { servers: list(1000, () => ({})) }],
    ['the variables of a server', { servers: [{ variables: many }] }],
    ['its security requirements', { security: list(1000, () => ({})) }],
    ['the schemes of a security requirement', { security: [many] }],
    ['the scopes of a scheme', { security: [{ key: names }] }],
  ])('counts what is read of each operation: %s', (_label, operation) => {
    for (const generating of [true, false]) {
      expect(() => check(sharedBy(600, { get: operation }), generating)).toThrow(ParseError);
      expect(() => check(sharedBy(400, { get: operation }), generating)).not.toThrow();
    }
  });

  it('counts the texts of a list by their length, and those of a map one by one, as a copy of it costs more', () => {
    const scopes = list(10_000, () => 'read');
    expect(() => check(sharedBy(600, { get: { security: [{ key: scopes }] } }))).not.toThrow();
    expect(() => check(sharedBy(700, { get: { security: [{ key: scopes }] } }))).toThrow(ParseError);
    const texts = map(1000, () => 'read');
    expect(() => check(sharedBy(400, { get: { 'x-mcp': { meta: texts } } }))).not.toThrow();
    expect(() => check(sharedBy(600, { get: { 'x-mcp': { meta: texts } } }))).toThrow(ParseError);
  });

  it('counts all that the scopes of one operation hold, as they are read before a tool copies them', () => {
    const scopes = (maps: number) => ({ paths: { '/a': { get: { security: [{ key: list(maps, () => many) }] } } } });
    expect(() => check(scopes(500))).not.toThrow();
    for (const generating of [true, false]) expect(() => check(scopes(600), generating)).toThrow(ParseError);
  });

  it.each<[string, Values]>([
    ['the schema and examples of a parameter', parameter({ schema: many, example: many, examples: many })],
    ['the schema and examples of a request body', body({ schema: many, itemSchema: many, examples: many })],
    ['the headers and links of a response', response({ headers: many, links: many, 'x-more': many })],
    ['callbacks and other extensions', { callbacks: many, 'x-speakeasy-mcp': many, 'x-more': many }],
    [
      'what no tool takes from an extension',
      { 'x-mcp': { ...many, annotations: many, title: long, description: long } },
    ],
    ['its texts', { summary: long, description: long }],
  ])('does not count what is read once, or has a limit of its own: %s', (_label, operation) => {
    expect(() => check(sharedBy(10_000, { get: operation, 'x-more': many, summary: long }))).not.toThrow();
  });

  /** `uses` paths whose operations have an `x-mcp` of their own, with the same `value` in it */
  const inMeta = (uses: number, value: unknown) => ({
    paths: map(uses, () => ({ get: { 'x-mcp': { meta: { deeper: [value] } } } })),
  });

  it('counts a value that something small of each operation names, at any depth, as each tool copies it', () => {
    expect(() => check(inMeta(501, many))).not.toThrow();
    expect(() => check(inMeta(502, many))).toThrow(ParseError);
    expect(() =>
      check(
        inMeta(
          6000,
          map(100, () => 1),
        ),
      ),
    ).not.toThrow();
    expect(() =>
      check(
        inMeta(
          6000,
          map(101, () => 1),
        ),
      ),
    ).toThrow(ParseError);
  });

  it('counts what one tool may copy at most, however much its values expand to', () => {
    let value: unknown = 1;
    for (let level = 0; level < 40; level++) value = { left: value, right: value };
    expect(() => check(inMeta(10, value))).not.toThrow();
    expect(() => check(inMeta(30, value))).toThrow(ParseError);
  });

  it('counts as much of a value as `maxSchemaNodes` lets a tool copy, and never less than the default does', () => {
    // 200,200 values: the third use repeats them for the second time, the fourth for the third
    const value = list(200, () => map(1000, () => 1, 'k'));
    const at = (uses: number, maxSchemaNodes?: number) => () => check(inMeta(uses, value), true, maxSchemaNodes);
    expect(at(3, 1_000_000)).not.toThrow();
    expect(at(4, 1_000_000)).toThrow(ParseError);
    // Up to 25,000 of them, and the 1,000 of the entry where reading stops
    for (const maxSchemaNodes of [undefined, 1, 25_000]) {
      expect(at(19, maxSchemaNodes)).not.toThrow();
      expect(at(22, maxSchemaNodes)).toThrow(ParseError);
    }
  });

  it('refuses a value that expands without end where `maxSchemaNodes` is no limit, though one operation has it', () => {
    let value: unknown = 1;
    for (let level = 0; level < 40; level++) value = { left: value, right: value };
    expect(() => check(inMeta(1, value), true, Infinity)).toThrow(ParseError);
    // A long value that repeats nothing is no such value
    const long = list(600, () => map(1000, () => 1, 'k'));
    expect(() => check(inMeta(1, long), true, Infinity)).not.toThrow();
    expect(() => check(inMeta(2, long), true, Infinity)).toThrow(ParseError);
  });

  it('leaves out a value inside itself, as a copy does, and counts one that stands beside itself', () => {
    const small: Values = {};
    small.self = [small];
    expect(() => check(inMeta(6000, small))).not.toThrow();

    const root: Values = {};
    const branch = { ...map(299, () => 1), up: root, down: [root] };
    // 607 values: 3 of its own, and twice the 301 of the branch and the 1 of the list in it
    Object.assign(root, { left: branch, right: branch, self: root });
    // The first use repeats the branch alone: 302 + 823 x 607 is under the limit, one use more is not
    expect(() => check(inMeta(1 + 823, root))).not.toThrow();
    expect(() => check(inMeta(1 + 824, root))).toThrow(ParseError);
  });

  const additional = (count: number, more: Values = {}) => ({
    additionalOperations: map(count, () => ({ responses, ...more }), 'M'),
  });
  const entries = list(1000, () => ({}));
  /** They count as 1,000 values too, where a tool takes them from its path item or the document */
  const servers = list(5000, () => ({}));

  it.each<[string, (operations: number) => Values]>([
    ['the servers of the document', (count) => ({ servers, paths: { '/a': additional(count) } })],
    ['the security of the document', (count) => ({ security: entries, paths: { '/a': additional(count) } })],
    ['the servers of a path item', (count) => ({ paths: { '/a': { servers, ...additional(count) } } })],
    ['the parameters of a path item', (count) => ({ paths: { '/a': { parameters: entries, ...additional(count) } } })],
  ])('counts %s for each operation where tools are made: validation reads them once', (_label, more) => {
    expect(() => check(more(600))).toThrow(ParseError);
    expect(() => check(more(400))).not.toThrow();
    expect(() => check(more(600), false)).not.toThrow();
  });

  it('counts servers a fifth, from 101 values on', () => {
    const at = (length: number, operations: number) =>
      check({ servers: list(length, () => ({})), paths: { '/a': additional(operations) } });
    expect(() => at(100, 30_000)).not.toThrow();
    // 500,000 is 24,691 times a fifth of 101, with the path at 0.05
    expect(() => at(101, 1 + 24_691)).not.toThrow();
    expect(() => at(101, 1 + 24_692)).toThrow(ParseError);
  });

  it.each<[string, Values, Values]>([
    ['the security of the document', { security: entries }, { security: [] }],
    ['the servers of the document', { servers }, { servers: [{}] }],
    ['the servers of the document, after a list without one', { servers }, { servers: ['no server', {}] }],
  ])('does not count %s for an operation that has its own', (_label, more, own) => {
    expect(() => check({ ...more, paths: { '/a': additional(600, own) } })).not.toThrow();
    expect(() => check({ ...more, paths: { '/a': additional(600) } })).toThrow(ParseError);
  });

  it.each<[string, Values, Values]>([
    ['a `security` that is no list', { security: entries }, { security: 'none' }],
    ['an empty list of servers', { servers }, { servers: [] }],
    ['a list of servers without one', { servers }, { servers: ['no server'] }],
  ])('counts what the document has for an operation with %s', (_label, more, own) => {
    expect(() => check({ ...more, paths: { '/a': additional(600, own) } })).toThrow(ParseError);
  });

  it('counts the servers of the operation, else of its path item, else of the document', () => {
    const own = { servers: [{}] };
    const inPathItem = (more: Values, inOperation?: Values) => ({
      ...more,
      paths: { '/a': { servers, ...additional(600, inOperation) } },
    });
    expect(() => check(inPathItem({}))).toThrow(ParseError);
    expect(() => check(inPathItem({ servers }, own))).not.toThrow();
    expect(() => check({ servers, paths: { '/a': { ...own, ...additional(600) } } })).not.toThrow();
    expect(() => check({ servers, paths: { '/a': { servers: [], ...additional(600) } } })).toThrow(ParseError);
  });

  it('counts the lists of a path item that many paths have for validation too', () => {
    expect(() => check(sharedBy(600, { parameters: entries, get: {} }), false)).toThrow(ParseError);
    expect(() => check(sharedBy(400, { parameters: entries, get: {} }), false)).not.toThrow();
  });

  it('counts the operations that path items share, whatever is beside a reference to one', async () => {
    const operations = map(100, () => ({ responses }), 'M');
    const from = (more: Values, paths: number, one: (index: number) => Values) =>
      OpenAPIToolGenerator.fromJSON(document({ paths: map(paths, one), components: { pathItems: { Shared: more } } }));
    // 50 for each tool, from the second path on
    const beside = (index: number) => ({ $ref: '#/components/pathItems/Shared', summary: `Path ${index}` });
    const inIt = () => ({ additionalOperations: { $ref: '#/components/pathItems/Shared/additionalOperations' } });
    for (const one of [beside, inIt]) {
      expect(await (await from({ additionalOperations: operations }, 90, one)).generateTools()).toHaveLength(9_000);
      const refused = await from({ additionalOperations: operations }, 102, one);
      await expect(refused.generateTools()).rejects.toThrow('The operations of the document share more than 500000 values');
      await expect(refused.validate()).rejects.toThrow('The operations of the document share more than 500000 values');
    }
    // One operation that many path items have costs what its tool costs
    const single = () => ({ get: { $ref: '#/components/pathItems/Shared/get' } });
    expect(await (await from({ get: { responses } }, 3_000, single)).generateTools()).toHaveLength(3_000);
  });

  it('counts the name of a path for each of its operations after the first', () => {
    const path = `/${'p'.repeat(99_996)}`;
    expect(() => check({ paths: { [path]: additional(501) } })).not.toThrow();
    expect(() => check({ paths: { [path]: additional(502) } })).toThrow(ParseError);
    // A shorter one counts for as much, by the number of the operations
    expect(() => check({ paths: { ['p'.repeat(9_997)]: additional(5001) } })).not.toThrow();
    expect(() => check({ paths: { ['p'.repeat(9_997)]: additional(5002) } })).toThrow(ParseError);
    // Paths without operations take nothing off the count
    expect(() => check({ paths: { ...map(600, () => ({}), path), [path]: additional(502) } })).toThrow(ParseError);
  });

  it('counts every parameter that the operations of a path item take from it', () => {
    // A name and a location: two values, and their text
    const at = (operations: number) =>
      check({ paths: { '/': { parameters: list(10, () => ({ name: 'q'.repeat(7), in: 'query' })), ...additional(operations) } } });
    // Ten times 1 + 0.1 + 0.08, and the path at 0.04
    const each = 10 * 1.18 + 0.04;
    expect(() => at(Math.floor(500_000 / each))).not.toThrow();
    expect(() => at(Math.ceil(500_000 / each) + 2)).toThrow(ParseError);
  });

  it.each([
    [{}],
    [{ paths: null }],
    [{ paths: [] }],
    [{ paths: 'text' }],
    [{ paths: { '/a': null, '/b': 'b', '/c': {}, '/d': { get: 1 } } }],
  ])('accepts %j', (more) => {
    expect(() => check(more)).not.toThrow();
  });

  it('does not read a path item that is still a reference', () => {
    expect(() => check(sharedBy(1000, { $ref: './shop.yaml', ...pathItemOf(1000) }))).not.toThrow();
  });
});

describe('a document whose operations share too much', () => {
  /** What `run` fails with. Not `rejects`, which prints a thousand tools when nothing is refused */
  const errorOf = (run: Promise<unknown>): Promise<unknown> =>
    run.then(
      () => 'not refused',
      (error: unknown) => error,
    );
  const refusal = {
    name: 'ParseError',
    message: expect.stringMatching(/^The operations of the document share more than 500000 values/),
    context: { maxRepeatedValues: 500_000 },
  };
  const operation = { responses: { ...responses, ...map(600, () => ({}), 'x-') } };
  const paths = map(1000, () => ({ $ref: '#/components/pathItems/Shared' }));
  const shared = document({ paths, components: { pathItems: { Shared: { get: operation } } } }, '3.1.0');
  const swagger = {
    swagger: '2.0',
    info: { title: 'Shop', version: '1' },
    host: 'shop.example',
    paths: map(1000, () => ({ $ref: '#/x-shared' })),
    'x-shared': { get: operation },
  };

  it.each([
    ['OpenAPI', shared],
    ['Swagger 2.0', swagger],
  ])('is refused by generateTools(), score() and validate(), on every call: %s', async (_label, more) => {
    for (const validate of [true, false]) {
      const generator = await OpenAPIToolGenerator.fromJSON(more, { validate });
      for (let call = 0; call < 2; call++) {
        expect(await errorOf(generator.generateTools())).toMatchObject(refusal);
        expect(await errorOf(generator.score())).toMatchObject(refusal);
        expect(await errorOf(generator.validate())).toMatchObject(refusal);
      }
    }
  });

  it('is still linted, and still makes a single tool without validation', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(shared, { validate: false });
    expect((await generator.lint()).findings.length).toBeGreaterThan(0);
    expect((await generator.generateTool('/p1', 'get')).metadata.path).toBe('/p1');
    const validating = await OpenAPIToolGenerator.fromJSON(shared);
    expect(await errorOf(validating.generateTool('/p1', 'get'))).toMatchObject(refusal);
  });

  it('is refused by generateTools() alone when validation reads the shared lists once', async () => {
    const servers = list(3000, (index) => ({ url: `https://shop${index}.example` }));
    const more = document({ servers, paths: map(1000, () => ({ get: { responses } })) });
    const generator = await OpenAPIToolGenerator.fromJSON(more);
    expect((await generator.validate()).valid).toBe(true);
    expect((await generator.generateTool('/p1', 'get')).metadata.servers).toHaveLength(3000);
    expect(await errorOf(generator.generateTools())).toMatchObject(refusal);
  });

  it('is refused when a raised `maxSchemaNodes` lets each tool copy more', async () => {
    const values = list(200, () => map(1000, () => 1, 'k'));
    const more = document({
      paths: map(10, () => ({ $ref: '#/components/pathItems/Shared' })),
      components: { pathItems: { Shared: { get: { responses, 'x-frontmcp': { meta: { values } } } } } },
    });
    const generator = await OpenAPIToolGenerator.fromJSON(more);
    expect((await generator.validate()).valid).toBe(true);
    expect(await errorOf(generator.generateTools({ maxSchemaNodes: 1_000_000 }))).toMatchObject(refusal);
    expect(await errorOf(generator.score({ maxSchemaNodes: Infinity }))).toMatchObject(refusal);
    // With the default limit no tool can hold the value, and the run goes on
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await generator.generateTools()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(10);
    warn.mockRestore();
  });

  it('is no document of many regional servers, which each tool copies in no time', async () => {
    const variables = map(3, () => ({ default: 'eu', enum: ['eu', 'us', 'ap'], description: 'Where it runs.' }), 'v');
    const servers = list(30, (index) => ({ url: `https://shop${index}.example/{v0}/{v1}/{v2}`, variables }));
    const more = document({ servers, paths: map(3000, () => ({ get: { responses } })) });
    const generator = await OpenAPIToolGenerator.fromJSON(more);
    expect(await generator.generateTools()).toHaveLength(3000);
  });

  it('is refused before it is converted from Swagger 2.0, which makes a path item for each path', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(swagger, { validate: false });
    expect(await errorOf(generator.lint())).toMatchObject(refusal);
    expect(await errorOf(generator.generateTool('/p1', 'get'))).toMatchObject(refusal);
  });

  it('is refused with `dereference: false`, where the references are read for each operation', async () => {
    const requestBody = { $ref: '#/components/requestBodies/Shared' };
    const generator = await OpenAPIToolGenerator.fromJSON(
      document({
        paths: map(1000, () => ({ post: { requestBody, responses } })),
        components: { requestBodies: { Shared: { content: map(600, () => ({ schema: {} }), 'text/x') } } },
      }),
      { dereference: false },
    );
    expect(await errorOf(generator.generateTools())).toMatchObject(refusal);
    expect(await errorOf(generator.validate())).toMatchObject(refusal);
  });

  it('is validated and makes every tool when what they share comes to less', async () => {
    const fewer = { ...shared, paths: map(400, () => ({ $ref: '#/components/pathItems/Shared' })) };
    const generator = await OpenAPIToolGenerator.fromJSON(fewer);
    expect((await generator.validate()).valid).toBe(true);
    expect(await generator.generateTools()).toHaveLength(400);
  });
});
