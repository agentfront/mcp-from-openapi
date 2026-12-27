import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OpenAPIToolGenerator } from '../generator';
import type { LoadOptions } from '../types';

type Values = Record<string, any>;

const ok = { 200: { description: 'ok' } };
const info = { title: 't', version: '1' };
const code = { $ref: '#/components/schemas/Code', maxLength: 5 };

describe('a $ref beside other keywords in a schema', () => {
  async function codeInput(openapi: string, property: unknown) {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi,
        info,
        servers: [{ url: 'https://api.example.test' }],
        components: { schemas: { Code: { type: 'string', pattern: '^[A-Z]+$' } } },
        paths: {
          '/p': {
            post: {
              operationId: 'p',
              requestBody: {
                required: true,
                content: { 'application/json': { schema: { type: 'object', properties: { code: property } } } },
              },
              responses: ok,
            },
          },
        },
      },
      { validate: false },
    );
    const [tool] = await generator.generateTools();
    return tool.inputSchema.properties?.['code'];
  }

  it.each(['3.1.0', '3.2.0'])('applies with its target in a %s document', async (openapi) => {
    expect(await codeInput(openapi, code)).toEqual({
      allOf: [{ type: 'string', pattern: '^[A-Z]+$' }],
      maxLength: 5,
      'x-parameter-location': 'body',
    });
  });

  it('is replaced by its target in a 3.0 document, as OpenAPI 3.0 says', async () => {
    expect(await codeInput('3.0.3', code)).toEqual({
      type: 'string',
      pattern: '^[A-Z]+$',
      'x-parameter-location': 'body',
    });
  });

  it('says nothing more when nothing beside it is a keyword that applies, or a text', async () => {
    const beside = { $comment: 'Note', 'x-order': 1, summary: 'Code', title: null, description: 5 };
    expect(await codeInput('3.1.0', { $ref: '#/components/schemas/Code', ...beside })).toEqual({
      type: 'string',
      pattern: '^[A-Z]+$',
      'x-parameter-location': 'body',
    });
  });

  it('keeps a pointer to an existing allOf member naming that member', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.1.0',
        info,
        components: {
          schemas: {
            Code: { type: 'integer' },
            A: { $ref: '#/components/schemas/Code', allOf: [{ type: 'string' }], maxLength: 5 },
          },
        },
        paths: {
          '/p': {
            get: {
              operationId: 'p',
              parameters: [{ name: 'q', in: 'query', schema: { $ref: '#/components/schemas/A/allOf/0' } }],
              responses: ok,
            },
          },
        },
      },
      { validate: false },
    );
    const [tool] = await generator.generateTools();
    expect(tool.inputSchema.properties?.['q']).toMatchObject({ type: 'string' });
  });

  it('marks a property readOnly through the keyword beside it', async () => {
    expect(await codeInput('3.1.0', { $ref: '#/components/schemas/Code', readOnly: true })).toBeUndefined();
  });

  it('adds the required fields beside a body $ref', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      {
        openapi: '3.1.0',
        info,
        components: { schemas: { Pet: { type: 'object', properties: { name: { type: 'string' }, tag: {} } } } },
        paths: {
          '/p': {
            post: {
              operationId: 'p',
              requestBody: {
                required: true,
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/Pet', required: ['name'] } },
                },
              },
              responses: ok,
            },
          },
        },
      },
      { validate: false },
    );
    const [tool] = await generator.generateTools();
    expect(tool.mapper.map((entry) => entry.key)).toEqual(['name', 'tag']);
    expect(tool.inputSchema.required).toEqual(['name']);
  });
});

describe('the title and the description beside a $ref (issue #158)', () => {
  const to = (name: string, beside: object = {}) => ({ $ref: `#/components/schemas/${name}`, ...beside });
  const city = { type: 'object', properties: { city: { type: 'string' } } };
  const address = { title: 'Address', description: 'A postal address', ...city };

  const documentOf = (openapi: string, schemas: object, schema: object, more: object = {}) => ({
    openapi,
    info,
    servers: [{ url: 'https://shop.example' }],
    components: { schemas },
    paths: {
      '/order': {
        post: {
          operationId: 'order',
          ...{ requestBody: { content: { 'application/json': { schema } } }, ...more },
          responses: { 200: { description: 'ok', content: { 'application/json': { schema } } } },
        },
      },
    },
  });
  const loaded = async (document: object, options: LoadOptions = {}) => {
    const generator = await OpenAPIToolGenerator.fromJSON(document, options);
    const [tool] = await generator.generateTools();
    return { generator, tool, input: tool.inputSchema as Values, output: tool.outputSchema as Values };
  };
  const outputOf = async (openapi: string, schemas: object, schema: object) =>
    (await loaded(documentOf(openapi, schemas, schema))).output;

  it.each(['3.1.0', '3.2.0'])(
    'take the place of the ones of the schema, there alone, in a %s document',
    async (openapi) => {
      const properties = {
        shipping: to('Address', { description: 'Where the order goes' }),
        billing: to('Address', { title: 'Billing address', description: '' }),
        plain: to('Address'),
        alias: to('Alias'),
        both: to('Alias', { title: 'Both' }),
        limited: to('Address', { description: 'Limited', minProperties: 1 }),
      };
      const schemas = { Address: address, Alias: to('Address', { description: 'An alias' }) };
      expect((await outputOf(openapi, schemas, { type: 'object', properties }))['properties']).toEqual({
        shipping: { ...address, description: 'Where the order goes' },
        billing: { ...address, title: 'Billing address', description: '' },
        plain: address,
        // The one that is nearest counts
        alias: { ...address, description: 'An alias' },
        both: { ...address, title: 'Both', description: 'An alias' },
        limited: { allOf: [address], description: 'Limited', minProperties: 1 },
      });
    },
  );

  it('count as they do in a document that refers to others', async () => {
    const properties = {
      shipping: to('Address', { description: 'Where the order goes' }),
      both: to('Alias', { title: 'Both' }),
      list: { type: 'array', items: to('Alias', { description: 'One of them' }) },
    };
    const schemas = { Address: address, Alias: to('Address', { description: 'An alias' }) };
    const schema = { type: 'object', properties };
    const { output } = await loaded(documentOf('3.1.0', { ...schemas, Name: { $ref: 'package.json#/name' } }, schema), {
      documentUri: pathToFileURL(resolve('openapi.json')).href,
      refResolution: { allowedProtocols: ['file'] },
      validate: false,
    });
    expect(output['properties']).toEqual((await outputOf('3.1.0', schemas, schema))['properties']);
    expect(output['properties'].both).toEqual({ ...address, title: 'Both', description: 'An alias' });
  });

  it('count whatever else names the schema, in an extension before it and after it', async () => {
    const schemas = { Address: address, Alias: to('Address', { description: 'An alias' }) };
    const use = { 'x-ui': to('Alias'), type: 'object', properties: { alias: to('Alias') } };
    const document = documentOf('3.1.0', schemas, { type: 'array', items: { ...use, 'x-more': [to('Alias')] } });
    for (const more of [document, { 'x-first': to('Alias'), ...document }, { ...document, 'x-last': to('Alias') }]) {
      const { output } = await loaded(more);
      expect(output['items'].properties).toEqual({ alias: { ...address, description: 'An alias' } });
      expect(output['items']['x-ui']).toEqual(to('Alias'));
    }
  });

  it('are ignored in a 3.0 and in a 2.0 document, as those versions say', async () => {
    const properties = { shipping: to('Address', { title: 'S', description: 'Where the order goes' }) };
    expect((await outputOf('3.0.3', { Address: address }, { type: 'object', properties }))['properties']).toEqual({
      shipping: address,
    });
    const schema = { type: 'object', properties: { shipping: { ...properties.shipping, $ref: '#/definitions/A' } } };
    const swagger = { swagger: '2.0', info, host: 'shop.example', definitions: { A: address } };
    const { output } = await loaded({
      ...swagger,
      paths: {
        '/order': { get: { produces: ['application/json'], responses: { 200: { description: 'ok', schema } } } },
      },
    });
    expect(output['properties']).toEqual({ shipping: address });
  });

  it('are kept where a $ref leads to nothing, to itself, or to no object', async () => {
    const schemas = {
      ...{ Never: false, Empty: null, Itself: to('Itself', { title: 'Itself' }) },
      ...{ A: to('B', { title: 'A' }), B: to('A', { title: 'B', description: 'In a circle' }) },
    };
    const described = { description: 'Here' };
    const properties = {
      ...{ missing: to('Missing', described), empty: to('Empty', described), itself: to('Itself', described) },
      ...{ circle: to('A'), never: to('Never', described) },
    };
    const document = documentOf('3.1.0', schemas, { type: 'object', properties });
    const { output } = await loaded(document, { validate: false });
    expect(output['properties']).toEqual({
      ...{ missing: described, empty: described, itself: { title: 'Itself', ...described } },
      ...{ circle: { title: 'A', description: 'In a circle' }, never: { not: {} } },
    });
  });

  it('describe what a Reference Object leads to, where nothing else may stand beside it', async () => {
    const { generator, tool, input } = await loaded({
      ...{ openapi: '3.1.0', info, servers: [{ url: 'https://shop.example' }] },
      components: {
        parameters: { Limit: { name: 'limit', in: 'query', description: 'At most 100', schema: { type: 'integer' } } },
        responses: { Order: { description: 'An order', content: { 'application/json': { schema: city } } } },
        requestBodies: { Order: { description: 'An order', content: { 'application/json': { schema: city } } } },
      },
      paths: {
        '/order': {
          post: {
            parameters: [
              { $ref: '#/components/parameters/Limit', description: 'At most ten here', required: true, name: 'max' },
            ],
            requestBody: { $ref: '#/components/requestBodies/Order', description: 'Yours', required: true },
            responses: { 201: { $ref: '#/components/responses/Order', description: 'The new order', content: {} } },
          },
        },
      },
    });
    expect(input['properties'].limit).toEqual({
      type: 'integer',
      description: 'At most ten here',
      'x-parameter-location': 'query',
    });
    expect(input['required']).toBeUndefined();
    expect(tool.outputSchema).toMatchObject(city);
    const { post } = generator.getDocument().paths?.['/order'] as Values;
    expect(post.requestBody).toEqual({ description: 'Yours', content: { 'application/json': { schema: city } } });
    expect(post.responses[201].description).toBe('The new order');
  });

  it('describe a request body, and each input made of it', async () => {
    const Order = { type: 'object', description: 'An order', properties: { to: to('Address', { title: 'To' }) } };
    const body = to('Order', { description: 'Your order' });
    const { input } = await loaded(documentOf('3.1.0', { Order, Address: address }, body));
    expect(input['properties'].to).toEqual({ ...address, title: 'To', 'x-parameter-location': 'body' });

    const list = { type: 'array', description: 'Orders', items: to('Order') };
    const whole = await loaded(documentOf('3.1.0', { Order, List: list }, to('List', { description: 'Yours' })));
    expect(whole.input['properties'].body).toMatchObject({ type: 'array', description: 'Yours' });
  });

  it('leave a property that two members of an allOf body define alike as one schema', async () => {
    const memberOf = (beside: object) => ({ properties: { to: to('Address', beside), from: to('Address') } });
    const body = { type: 'object', allOf: [memberOf({ title: 'First' }), memberOf({ description: 'Where it goes' })] };
    const { input } = await loaded(documentOf('3.1.0', { Address: address }, body));
    expect(input['properties']).toEqual({
      to: { ...address, description: 'Where it goes', 'x-parameter-location': 'body' },
      from: { ...address, 'x-parameter-location': 'body' },
    });
    // Another schema still has to hold as well
    const other = { type: 'object', allOf: [memberOf({}), { properties: { to: to('Code', { title: 'Code' }) } }] };
    const both = await loaded(
      documentOf('3.1.0', { Address: address, Code: { type: 'object', maxProperties: 1 } }, other),
    );
    expect(both.input['properties'].to.allOf).toEqual([address, { type: 'object', maxProperties: 1, title: 'Code' }]);
  });

  it.each(['summary', 'title', 'description'])('leave out a body that holds nothing, with a %s', async (text) => {
    const Nothing = { type: 'object', additionalProperties: false };
    for (const beside of [{}, { [text]: 'Say nothing' }]) {
      for (const schema of [to('Nothing', beside), { allOf: [to('Nothing', beside)] }]) {
        expect((await loaded(documentOf('3.1.0', { Nothing }, schema))).input['properties']).toEqual({});
      }
    }
  });

  describe('of a schema that contains itself', () => {
    const Category = {
      type: 'object',
      description: 'A category',
      properties: {
        name: { type: 'string' },
        parent: to('Category', { description: 'The one above' }),
        first: to('Category', { title: 'First', description: 'The first one below' }),
        all: { type: 'array', items: to('Category') },
      },
    };
    const once = {
      ...Category,
      properties: {
        name: { type: 'string' },
        parent: { description: 'The one above' },
        first: { title: 'First', description: 'The first one below' },
        all: { type: 'array', items: {} },
      },
    };
    const schema = {
      type: 'object',
      properties: { main: to('Category', { description: 'The main one' }), any: to('Category') },
    };
    const expected = { main: { ...once, description: 'The main one' }, any: once };

    it('are kept where it comes again, and it is described once', async () => {
      expect((await outputOf('3.1.0', { Category }, schema))['properties']).toEqual(expected);
    });
  });

  it('change nothing else in a tool, whatever the schema', async () => {
    const schemas = {
      Text: { type: 'string', maxLength: 5 },
      // Of keywords that are left out as mistakes, a body still counts as holding them
      Mistaken: { type: 'object', minProperties: 'two', properties: { a: { type: 'string' } } },
      Tuple: { type: 'array', items: [{ type: 'string' }, { type: 'integer' }], additionalItems: false },
      // Above a cut, a schema that says what is not allowed would refuse what the document accepts
      Deep: { properties: { deeper: to('Deep'), not: { not: to('Deep') } } },
      Loose: {
        ...{ not: to('Deep'), if: to('Deep'), then: to('Text'), contains: to('Deep'), maxContains: 1 },
        ...{ oneOf: [to('Deep'), to('Text')], unevaluatedProperties: false, dependentSchemas: { a: to('Deep') } },
      },
      Closed: { type: 'object', additionalProperties: false, properties: { deep: to('Deep'), text: to('Text') } },
      Enumerated: { enum: ['a', 'b'], default: 'a', examples: ['b'], 'x-kind': { of: to('Text') } },
      Joined: { allOf: [to('Closed'), to('Text', { minLength: 1 }), { anyOf: [to('Loose'), to('Tuple')] }] },
    };
    const names = Object.keys(schemas);
    const bodies = [...names, 'all'].map((name) =>
      name === 'all'
        ? { type: 'object', properties: Object.fromEntries(names.map((each) => [each, to(each)])) }
        : to(name),
    );
    const isReference = (value: unknown): boolean => typeof value === 'object' && value !== null && '$ref' in value;
    const describe = (_key: string, value: unknown) =>
      isReference(value) ? { ...(value as object), title: 'Here', description: 'Of this one' } : value;
    // Without the texts, but for the note of a cut
    const undescribed = (value: unknown): unknown =>
      JSON.parse(
        JSON.stringify(value, (key, each) => {
          if (key === 'title') return undefined;
          return key === 'description' ? /\[Truncated.*$/.exec(each)?.[0] : each;
        }),
      );
    for (const maxSchemaDepth of [2, 3, 4, 10]) {
      for (const body of bodies) {
        const plain = documentOf('3.1.0', schemas, body);
        const described = JSON.parse(JSON.stringify(plain, describe));
        const [before, after] = await Promise.all(
          [plain, described].map(async (document) => {
            const generator = await OpenAPIToolGenerator.fromJSON(document, { validate: false });
            const tools = await generator.generateTools({ maxSchemaDepth });
            const lint = await generator.lint();
            return { tools, lint, diagnostics: generator.getDiagnostics() };
          }),
        );
        expect(undescribed(after.tools)).toEqual(undescribed(before.tools));
        expect(after.lint).toEqual(before.lint);
        expect(after.diagnostics).toEqual(before.diagnostics);
      }
    }
  });
});

describe('an extension of a schema', () => {
  const select = { widget: 'select', of: [{ label: 'Small' }] };
  /** The tool of a document of each version whose answer has the two properties */
  const outputOf = async (version: string, size: object, colour: object) => {
    const at = version === '2.0' ? 'definitions' : 'components/schemas';
    const to = (place: string) => ({ $ref: `#/${at}/${place}` });
    const schemas = {
      Size: size,
      Colour: colour,
      Used: { type: 'object', properties: { size: to('Size'), colour: to('Colour') } },
    };
    const answer =
      version === '2.0' ? { schema: to('Used') } : { content: { 'application/json': { schema: to('Used') } } };
    const generator = await OpenAPIToolGenerator.fromJSON({
      ...(version === '2.0'
        ? { swagger: '2.0', host: 'shop.example', definitions: schemas }
        : { openapi: version, components: { schemas } }),
      info,
      paths: { '/a': { get: { responses: { 200: { description: 'ok', ...answer } } } } },
    });
    const [tool] = await generator.generateTools();
    return (tool.outputSchema as Values)['properties'];
  };

  it.each(['2.0', '3.0.3', '3.1.0', '3.2.0'])(
    'is there as written, a value or a $ref, in a %s document',
    async (version) => {
      const at = version === '2.0' ? 'definitions' : 'components/schemas';
      const toUi = { $ref: `#/${at}/Size/x-ui` };
      const size = { type: 'string', 'x-ui': select };
      // The value that is written in one schema is what the other refers to, directly and below
      expect(await outputOf(version, size, { type: 'string', 'x-ui': toUi, 'x-more': { ui: [toUi] } })).toEqual({
        size,
        colour: { type: 'string', 'x-ui': toUi, 'x-more': { ui: [toUi] } },
      });
      const toLabel = { $ref: `#/${at}/Size/x-ui/of/0/label` };
      expect(await outputOf(version, size, { type: 'string', 'x-label': toLabel })).toEqual({
        size,
        colour: { type: 'string', 'x-label': toLabel },
      });
    },
  );
});

describe('a $ref to a name of a schema (issue #133)', () => {
  const note = { type: 'string', maxLength: 200 };
  const size = { $anchor: 'size', type: 'string', enum: ['S', 'M'] };
  const gift = {
    $id: 'https://shop.example/schemas/gift',
    type: 'object',
    $defs: { note },
    properties: { note: { $ref: '#/$defs/note' }, size: { $ref: '#/components/schemas/Size' } },
  };
  const order = {
    type: 'object',
    properties: { size: { $ref: '#size' }, gift: { $ref: '#/components/schemas/Gift' } },
  };

  const documentOf = (openapi: string, schemas: object, schema: object = { $ref: '#/components/schemas/Order' }) => ({
    openapi,
    info,
    servers: [{ url: 'https://shop.example' }],
    components: { schemas },
    paths: {
      '/order': {
        get: {
          operationId: 'order',
          responses: { 200: { description: 'ok', content: { 'application/json': { schema } } } },
        },
      },
    },
  });
  const outputOf = async (document: object, options: LoadOptions = {}) => {
    const generator = await OpenAPIToolGenerator.fromJSON(document, options);
    const [tool] = await generator.generateTools();
    const output = tool.outputSchema as Record<string, any>;
    return { output, codes: generator.getDiagnostics().map(({ code }) => code) };
  };
  const plainSize = { type: 'string', enum: ['S', 'M'] };

  it.each(['3.1.0', '3.2.0'])('is replaced by the schema in a %s document', async (openapi) => {
    const { output, codes } = await outputOf(documentOf(openapi, { Order: order, Size: size, Gift: gift }));
    expect(output['properties']).toEqual({
      size: plainSize,
      gift: { type: 'object', $defs: { note }, properties: { note, size: plainSize } },
    });
    expect(codes).toEqual([]);
  });

  it.each(['3.0.3', '3.0.4'])('means nothing in a %s document, which now says so', async (openapi) => {
    const { output, codes } = await outputOf(documentOf(openapi, { Order: order, Size: size, Gift: gift }));
    expect(output['properties']).toEqual({
      size: {},
      gift: { type: 'object', $defs: { note }, properties: { note: {}, size: plainSize } },
    });
    expect(codes).toEqual(['UNRESOLVED_REFERENCE', 'UNRESOLVED_REFERENCE']);
  });

  it('ends where the schema refers to itself, and shares one that is used twice', async () => {
    const node = { $anchor: 'node', type: 'object', properties: { next: { $ref: '#node' }, name: { type: 'string' } } };
    const { output } = await outputOf(
      documentOf(
        '3.1.0',
        { Node: node },
        { type: 'object', properties: { a: { $ref: '#node' }, b: { $ref: '#node' } } },
      ),
    );
    const written = { type: 'object', properties: { next: {}, name: { type: 'string' } } };
    expect(output['properties']).toEqual({ a: written, b: written });
  });

  it('takes a boolean schema, and the keywords beside it', async () => {
    const schemas = {
      G: { $id: 'https://shop.example/g', $defs: { no: false }, properties: { no: { $ref: '#/$defs/no' } } },
    };
    const beside = { $ref: '#size', maxLength: 1 };
    const { output } = await outputOf(
      documentOf(
        '3.1.0',
        { ...schemas, Size: size },
        { type: 'object', properties: { g: { $ref: '#/components/schemas/G' }, beside } },
      ),
    );
    expect(output['properties'].g.properties).toEqual({ no: { not: {} } });
    expect(output['properties'].beside).toEqual({ allOf: [plainSize], maxLength: 1 });
  });

  it('does not fail over a name two schemas have, and leaves a $dynamicRef alone', async () => {
    const { output, codes } = await outputOf(
      documentOf(
        '3.1.0',
        { Size: size, Again: { ...size, enum: ['L'] }, G: { ...gift, $dynamicAnchor: 'g' }, H: { ...gift } },
        { type: 'object', properties: { size: { $ref: '#size' }, any: { $dynamicRef: '#g' } } },
      ),
    );
    // A tool with a `$dynamicRef` keeps the names it could need
    expect(output['properties']).toEqual({ size, any: { $dynamicRef: '#g' } });
    expect(codes).toEqual([]);
  });

  it('stays as written without dereferencing', async () => {
    const { output, codes } = await outputOf(documentOf('3.1.0', { Order: order, Size: size, Gift: gift }, order), {
      dereference: false,
    });
    expect(output['properties']).toEqual(order.properties);
    expect(codes).toEqual([]);
  });

  describe('in a document that refers to another one', () => {
    let server: Server;
    let other: string;
    beforeAll(async () => {
      server = createServer((_request, response) => {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ type: 'integer', $defs: { t: { type: 'null' } } }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      other = `http://127.0.0.1:${(server.address() as AddressInfo).port}/other.json`;
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));
    const options: LoadOptions = { refResolution: { allowInternalIPs: true } };

    // The reference parser reads a pointer from the nearest `$id` in a 3.1 document, and from the document in a 3.2 one
    it.each(['3.1.0', '3.2.0'])('is replaced by the schema in a %s document', async (openapi) => {
      const { output, codes } = await outputOf(
        documentOf(openapi, {
          Order: { type: 'object', properties: { ...order.properties, count: { $ref: other } } },
          Size: size,
          Gift: { ...gift, properties: { note: gift.properties.note } },
        }),
        options,
      );
      expect(output['properties'].size).toEqual(plainSize);
      expect(output['properties'].count.type).toEqual('integer');
      expect(output['properties'].gift.properties).toEqual({ note });
      expect(codes).toEqual([]);
    });

    // It takes names and `$id`s for parts of a URL, and none of these is one it can read
    it.each(['3.1.0', '3.2.0'])('loads as before whatever the names are in a %s document', async (openapi) => {
      const names = ['k'.repeat(300), 'a\tb', '100%', 'Page`1[[Order, Shop]]', '$ref'];
      const ids = [other, 'other.json', 'my schema', 'https://shop.example/s#x', 'https://shop.example/s'];
      for (const [index, name] of names.entries()) {
        const here = { [name]: { $anchor: 'here', type: 'string' } };
        const own = { $id: ids[index], $defs: here, properties: { own: { $ref: '#here' } } };
        const { output, codes } = await outputOf(
          documentOf(
            openapi,
            { Own: own, Same: { $id: ids[index], $defs: { size } }, [name]: { $anchor: 'top', type: 'boolean' } },
            {
              type: 'object',
              properties: { own: { $ref: '#/components/schemas/Own' }, top: { $ref: '#top' }, n: { $ref: other } },
            },
          ),
          options,
        );
        expect(output['properties'].own.properties).toEqual({ own: { type: 'string' } });
        expect(output['properties'].top).toEqual({ type: 'boolean' });
        expect(codes).not.toContain('UNRESOLVED_REFERENCE');
      }
    });

    it('follows one that leads to the next, and reads a circle of them as any value', async () => {
      const schemas = {
        G: {
          $id: 'https://shop.example/g',
          $defs: {
            first: { $ref: '#/$defs/second' },
            second: { $ref: '#size' },
            size,
            count: { $anchor: 'count', properties: { n: { $ref: other } } },
            ping: { $ref: '#/$defs/pong' },
            pong: { $ref: '#/$defs/ping' },
          },
          properties: {
            first: { $ref: '#/$defs/first' },
            again: { $ref: '#/$defs/second' },
            count: { $ref: '#count' },
            ping: { $ref: '#/$defs/ping' },
          },
        },
        // The parser copies a reference that another one with a `description` leads to
        Copied: { $ref: '#top' },
        Top: { $anchor: 'top', type: 'boolean' },
      };
      const copied = { $ref: '#/components/schemas/Copied', description: 'A copy' };
      const { output } = await outputOf(
        documentOf(
          '3.2.0',
          { ...schemas, List: { type: 'object', properties: { g: { $ref: '#/components/schemas/G' }, copied } } },
          { $ref: '#/components/schemas/List' },
        ),
        options,
      );
      const { first, again, count, ping } = output['properties'].g.properties;
      expect([first, again, ping]).toEqual([plainSize, plainSize, {}]);
      expect(count.properties.n.type).toBe('integer');
      expect(output['properties'].copied).toEqual({ type: 'boolean' });
    });

    it('leaves the value of an extension as written', async () => {
      const named = { $ref: '#/components/schemas/Named' };
      const schema = { type: 'object', 'x-size': named, properties: { size: named, count: { $ref: other } } };
      const { output } = await outputOf(documentOf('3.1.0', { Named: { $ref: '#size' }, Size: size }, schema), options);
      expect(output['x-size']).toEqual(named);
      expect(output['properties'].size).toEqual(plainSize);
    });

    it('costs no more for many references to one deep place', async () => {
      let deep: object = { $anchor: 'deep', type: 'string' };
      for (let level = 0; level < 200; level++) deep = { properties: { ['level'.repeat(40) + level]: deep } };
      const properties = Object.fromEntries(
        Array.from({ length: 10_000 }, (_, index) => [`p${index}`, { $ref: '#deep' }]),
      );
      const { output } = await outputOf(
        documentOf(
          '3.1.0',
          { Deep: deep, Many: { properties } },
          { properties: { d: { $ref: '#deep' }, n: { $ref: other } } },
        ),
        options,
      );
      expect(output['properties'].d).toEqual({ type: 'string' });
    });

    it('is a warning when it leads to nothing, as the tool keeps it', async () => {
      const schema = { type: 'object', properties: { count: { $ref: other }, size: { $ref: '#nope' } } };
      const generator = await OpenAPIToolGenerator.fromJSON(documentOf('3.1.0', { Size: size }, schema), options);
      const [tool] = await generator.generateTools();
      expect(tool.outputSchema?.properties?.['size']).toEqual({ $ref: '#nope' });
      expect(generator.getDiagnostics()).toEqual([
        {
          severity: 'warning',
          code: 'UNRESOLVED_REFERENCE',
          message: 'The $ref "#nope" leads to nothing in the document; the tool keeps it as written',
          path: '/paths/~1order/get/responses/200/content/application~1json/schema/properties/size',
        },
      ]);
    });
  });
});
