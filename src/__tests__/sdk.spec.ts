/**
 * Tests for the MCP SDK registerTool adapter helper
 */

import { toSdkTool } from '../sdk';
import { OpenAPIToolGenerator } from '../generator';
import type { McpOpenAPITool } from '../types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const fullTool: McpOpenAPITool = {
  name: 'listItems',
  title: 'List Items',
  description: 'Lists items.',
  annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  outputSchema: { type: 'object', properties: { items: { type: 'array', items: { type: 'string' } } } },
  mapper: [],
  metadata: { path: '/items', method: 'get' },
};

describe('toSdkTool', () => {
  it('returns a registerTool-shaped [name, config] pair with raw schemas by default', () => {
    const [name, config] = toSdkTool(fullTool);

    expect(name).toBe('listItems');
    expect(config).toEqual({
      title: 'List Items',
      description: 'Lists items.',
      annotations: { readOnlyHint: true },
      inputSchema: fullTool.inputSchema,
      outputSchema: fullTool.outputSchema,
    });
  });

  it('omits absent optional fields instead of emitting undefined keys', () => {
    const minimal: McpOpenAPITool = {
      name: 'bare',
      description: 'Bare tool.',
      inputSchema: { type: 'object', properties: {} },
      mapper: [],
      metadata: { path: '/bare', method: 'post' },
    };
    const [, config] = toSdkTool(minimal);

    expect('title' in config).toBe(false);
    expect('outputSchema' in config).toBe(false);
    expect('annotations' in config).toBe(false);
  });

  it('wraps both schemas through a provided fromJsonSchema', () => {
    const wrapped: unknown[] = [];
    const fromJsonSchema = (schema: unknown) => {
      wrapped.push(schema);
      return { kind: 'wrapped', schema };
    };
    const [, config] = toSdkTool(fullTool, { fromJsonSchema });

    expect(wrapped).toEqual([fullTool.inputSchema, fullTool.outputSchema]);
    expect((config.inputSchema as any).kind).toBe('wrapped');
    expect((config.outputSchema as any).kind).toBe('wrapped');
  });

  it('omits output schemas whose root is not type object (MCP requirement)', () => {
    const arrayRoot: McpOpenAPITool = {
      ...fullTool,
      outputSchema: { type: 'array', items: { type: 'string' } },
    };
    expect('outputSchema' in toSdkTool(arrayRoot)[1]).toBe(false);

    const unionRoot: McpOpenAPITool = {
      ...fullTool,
      outputSchema: { oneOf: [{ type: 'object' }, { type: 'string' }] } as any,
    };
    expect('outputSchema' in toSdkTool(unionRoot)[1]).toBe(false);

    // the wrapper is never invoked for an omitted output schema
    const wrapped: unknown[] = [];
    toSdkTool(arrayRoot, { fromJsonSchema: (s) => (wrapped.push(s), s) });
    expect(wrapped).toEqual([arrayRoot.inputSchema]);
  });

  it.each([404, 500, '4XX', '5XX'])('omits the output schema of the error response %p alone', (status) => {
    // The document describes no success, or only a stream: a client would hold every successful result to the error's schema
    const outputSchema: any = { type: 'object', properties: { message: { type: 'string' } }, 'x-status-code': status };

    expect('outputSchema' in toSdkTool({ ...fullTool, outputSchema })[1]).toBe(false);
  });

  it.each([200, '2XX', 302, 0])('keeps the output schema of the response %p', (status) => {
    const outputSchema: any = { type: 'object', properties: { id: { type: 'string' } }, 'x-status-code': status };

    expect(toSdkTool({ ...fullTool, outputSchema })[1].outputSchema).toBe(outputSchema);
  });

  describe('with the union of several responses (issue #117)', () => {
    const object = (name: string) => ({ type: 'object', required: [name], properties: { [name]: { type: 'string' } } });
    const response = (status: unknown, schema: object, contentType = 'application/json'): any => ({
      ...schema,
      'x-status-code': status,
      'x-content-type': contentType,
    });
    const none = (status: unknown): any => ({ type: 'null', 'x-status-code': status });
    const union = (...anyOf: unknown[]): any => ({ anyOf, description: 'Several' });
    const registered = (outputSchema: any, metadata: object = {}) =>
      toSdkTool({ ...fullTool, outputSchema, metadata: { ...fullTool.metadata, ...metadata } })[1].outputSchema;

    const pet = response(200, object('name'));
    const job = response(202, object('job'));
    const error = response(404, object('error'));

    it('gives the schema of the one success, whatever the errors are', () => {
      expect(registered(union(pet, error))).toBe(pet);
      expect(registered(union(pet, response('4XX', { type: 'string' }), none(500)))).toBe(pet);

      const range = response('2XX', object('name'), 'application/vnd.api+json; charset=utf-8');
      expect(registered(union(range, response('5XX', { type: 'array' })))).toBe(range);
    });

    it('gives the union of several successes the root type object, without the errors', () => {
      const outputSchema = union(pet, job, error);

      expect(registered(outputSchema)).toEqual({ type: 'object', anyOf: [pet, job], description: 'Several' });
      // The tool still has every response
      expect(outputSchema).toEqual(union(pet, job, error));
    });

    it('passes the schema it gives to fromJsonSchema', () => {
      const wrapped: unknown[] = [];
      toSdkTool({ ...fullTool, outputSchema: union(pet, error) }, { fromJsonSchema: (schema) => wrapped.push(schema) });

      expect(wrapped).toEqual([fullTool.inputSchema, pet]);
    });

    it.each<[string, unknown[]]>([
      ['errors alone', [error, none(500)]],
      ['a list', [response(200, { type: 'array' }), error]],
      ['an object or null', [response(200, { type: ['object', 'null'] }), error]],
      ['any value', [response(200, {}), error]],
      ['no body beside an object', [pet, none(204), error]],
      ['a 204, which has no body, described as an object', [pet, response(204, object('name')), error]],
      ['a 205 described as an object', [response(205, object('name')), error]],
      ['XML', [response(200, object('name'), 'application/xml'), error]],
      ['any media type', [response(200, object('name'), '*/*'), error]],
      ['a redirect beside an object', [pet, response(302, object('url')), error]],
      ['a redirect and no success', [response('3XX', object('url')), response('4XX', object('error'))]],
      ['a 304', [pet, none(304), error]],
      ['schemas without a status', [object('name'), object('error')]],
    ])('gives none for %s', (_label, members) => {
      expect(registered(union(...members))).toBeUndefined();
    });

    it('gives none for a HEAD request, whose answer has no body, nor for a streamed response', () => {
      const responseStream = { statusCode: 200, contentType: 'text/event-stream', itemSchema: {} };

      expect(registered(union(pet, error), { method: 'head' })).toBeUndefined();
      expect(registered(union(pet, error), { method: 'Head' })).toBeUndefined();
      expect(registered(union(pet, error), { responseStream })).toBeUndefined();
    });

    it('gives none with a reference, which a client may not be able to follow', () => {
      const withOwner = (owner: object) => response(200, { type: 'object', properties: { owner } });
      const extension = { type: 'object', 'x-expands': { $ref: '#/components/schemas/User' } };

      expect(registered(union(withOwner({ $ref: '#/components/schemas/User' }), error))).toBeUndefined();
      expect(registered(union(withOwner({ $dynamicRef: '#user' }), error))).toBeUndefined();
      expect(registered(union(withOwner(extension), error))).toEqual(withOwner(extension));
    });

    it('gives none with a name, which a client may refuse the second time', () => {
      const twice = (name: object) => ({ type: 'object', properties: { a: name, b: name } });

      expect(registered(union(response(200, twice({ $id: 'https://example.com/pet' })), error))).toBeUndefined();
      expect(registered(union(response(200, twice({ $anchor: 'pet' })), error))).toBeUndefined();
      const property = response(200, object('$id'));
      expect(registered(union(property, error))).toBe(property);
    });

    it('gives none that a client of SDK v1 reads more narrowly, so that it refuses a right answer', () => {
      const withList = (list: object) => response(200, { type: 'object', properties: { list } });
      const text = { type: 'string' };
      const tuple = { type: 'array', prefixItems: [text] };

      expect(registered(union(withList({ ...tuple, items: { type: 'number' } }), error))).toBeUndefined();
      expect(registered(union(withList({ type: 'array', contains: text, minContains: 0 }), error))).toBeUndefined();
      // The same meaning in both, or a wider one
      for (const list of [tuple, { type: 'array', contains: text, minContains: 1 }, { type: 'array', items: text }]) {
        expect(registered(union(withList(list), error))).toEqual(withList(list));
      }
      // No schema but data
      const extension = { type: 'object', 'x-like': { ...tuple, items: text } };
      expect(registered(union(withList(extension), error))).toEqual(withList(extension));
      // The schema of a single response is passed on as before
      const single = withList({ ...tuple, items: { type: 'number' } });
      expect(registered(single)).toBe(single);
    });

    // A tool that was stored, or built by hand
    it('does not throw, whatever the tool holds', () => {
      const values = [() => 1, Symbol('a'), 1n, null, undefined, Number.NaN];
      const odd = response(200, { type: 'object', enum: values, title: values[1] });
      expect(registered(union(odd, error))).toBe(odd);
      for (const member of [...values, 'text', []]) expect(registered(union(pet, member, error))).toBeUndefined();
      expect(registered(union(response(200, { type: 'object' }, 7 as never), error))).toBeUndefined();

      const tool: any = { name: 'a', description: 'b', inputSchema: {}, outputSchema: union(pet, error) };
      for (const metadata of [undefined, null, {}, { method: 7 }]) {
        expect(toSdkTool({ ...tool, metadata })[1].outputSchema).toBe(pet);
      }
      const circular: any = object('name');
      circular.properties.self = circular;
      expect(registered(union(response(200, circular), error))).toBeUndefined();
    });

    it('gives one of up to 40,000 characters', () => {
      const odd = { enum: [null, 1, [], {}, { a: undefined }], required: [], $id: undefined };
      const long = (text: string) => response(200, { ...object('name'), ...odd, title: text });
      const rest = JSON.stringify(long('')).length;

      expect(registered(union(long('x'.repeat(40_000 - rest)), error))).toBeDefined();
      expect(registered(union(long('x'.repeat(40_001 - rest)), error))).toBeUndefined();
      // Two successes that fit alone do not together
      const half = long('x'.repeat(25_000));
      expect(registered(union(half, error))).toBe(half);
      expect(registered(union(half, half, error))).toBeUndefined();
      // Longer than any string can be
      const text = 'x'.repeat(2 ** 20);
      expect(registered(union(response(200, { type: 'object', enum: Array(1000).fill(text) }), error))).toBeUndefined();
    });

    it('leaves a union alone that is the schema of one response', () => {
      const own = { anyOf: [pet, error], 'x-status-code': 200 };

      expect(registered(own)).toBeUndefined();
      const typed = { type: 'object', ...own };
      expect(registered(typed)).toBe(typed);
      // Also a long one, as before
      const long = { ...typed, description: 'x'.repeat(50_000) };
      expect(registered(long, { method: 'head' })).toBe(long);
    });

    it('takes a missing schema for none, and the null a stored tool may have', () => {
      expect(registered(undefined)).toBeUndefined();
      expect(registered(null)).toBeUndefined();
    });
  });

  it('spreads into a registerTool-style call for generator output', async () => {
    const spec: any = {
      openapi: '3.0.0',
      info: { title: 'SDK API', version: '1.0.0' },
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            summary: 'List all items',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(spec);
    const [tool] = await generator.generateTools();

    const registered: Record<string, unknown> = {};
    const registerTool = (name: string, config: unknown) => {
      registered[name] = config;
    };
    registerTool(...toSdkTool(tool));

    expect(Object.keys(registered)).toEqual(['listItems']);
    expect((registered['listItems'] as any).title).toBe('List all items');
    expect((registered['listItems'] as any).annotations.readOnlyHint).toBe(true);
  });
});
