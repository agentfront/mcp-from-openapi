import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAPIToolGenerator } from '../generator';
import type { LoadOptions } from '../types';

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

  it('reads as before when only annotations are beside it', async () => {
    expect(await codeInput('3.1.0', { $ref: '#/components/schemas/Code', description: 'A code' })).toEqual({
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
