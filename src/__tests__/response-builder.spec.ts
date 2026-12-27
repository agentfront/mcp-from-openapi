/**
 * Tests for ResponseBuilder class
 */

import { hasLostExamples } from '../marked-values';
import { ResponseBuilder } from '../response-builder';

describe('ResponseBuilder', () => {
  describe('Constructor', () => {
    it('should use default options', () => {
      const builder = new ResponseBuilder();
      // Test behavior through build method
      expect(builder).toBeDefined();
    });

    it('should accept custom preferredStatusCodes', () => {
      const builder = new ResponseBuilder({ preferredStatusCodes: [201, 200] });
      expect(builder).toBeDefined();
    });

    it('should accept includeAllResponses option', () => {
      const builder = new ResponseBuilder({ includeAllResponses: false });
      expect(builder).toBeDefined();
    });
  });

  describe('build()', () => {
    it('should return undefined for empty responses', () => {
      const builder = new ResponseBuilder();
      expect(builder.build({})).toBeUndefined();
    });

    it('should return undefined for undefined responses', () => {
      const builder = new ResponseBuilder();
      expect(builder.build(undefined)).toBeUndefined();
    });

    it('should return undefined when no valid schemas extracted', () => {
      const builder = new ResponseBuilder();
      // All responses are references (which are skipped)
      const result = builder.build({
        '200': { $ref: '#/components/responses/Success' },
        '404': { $ref: '#/components/responses/NotFound' },
      } as any);
      expect(result).toBeUndefined();
    });

    it('should return single schema directly', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'application/json': {
              schema: { type: 'object', properties: { id: { type: 'string' } } },
            },
          },
        },
      });

      expect(result).toBeDefined();
      expect(result?.type).toBe('object');
      expect((result as any)['x-status-code']).toBe(200);
    });

    it('should return oneOf for multiple responses with includeAllResponses=true', () => {
      const builder = new ResponseBuilder({ includeAllResponses: true });
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'application/json': { schema: { type: 'object' } },
          },
        },
        '201': {
          description: 'Created',
          content: {
            'application/json': { schema: { type: 'string' } },
          },
        },
      });

      expect(result).toBeDefined();
      expect(result?.anyOf).toHaveLength(2);
      expect(result?.description).toBe('Response can be one of multiple status codes');
    });

    it('should return preferred schema when includeAllResponses=false', () => {
      const builder = new ResponseBuilder({
        includeAllResponses: false,
        preferredStatusCodes: [201],
      });
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'application/json': { schema: { type: 'object' } },
          },
        },
        '201': {
          description: 'Created',
          content: {
            'application/json': { schema: { type: 'string' } },
          },
        },
      });

      expect(result).toBeDefined();
      expect(result?.type).toBe('string');
      expect(result?.oneOf).toBeUndefined();
    });
  });

  describe('extractResponseSchemas()', () => {
    it('should skip an error or default response that is a reference', () => {
      const created = { description: 'Created', content: { 'application/json': { schema: { type: 'string' } } } };
      const reference = { $ref: '#/components/responses/Problem' };
      for (const status of ['404', '5XX', 'default']) {
        expect(new ResponseBuilder().build({ 201: created, [status]: reference } as any)?.type).toBe('string');
        expect(new ResponseBuilder().build({ [status]: reference } as any)).toBeUndefined();
      }
    });

    it('should skip default status code initially', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        default: {
          description: 'Default response',
          content: {
            'application/json': { schema: { type: 'object' } },
          },
        },
        '200': {
          description: 'Success',
          content: {
            'application/json': { schema: { type: 'string' } },
          },
        },
      });

      // Should prefer the 200 response over default
      expect(result?.type).toBe('string');
    });

    it('should use default response when no other schemas available', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        default: {
          description: 'Default response',
          content: {
            'application/json': { schema: { type: 'object', properties: { error: { type: 'string' } } } },
          },
        },
      });

      expect(result).toBeDefined();
      expect(result?.type).toBe('object');
      expect((result as any)['x-status-code']).toBe(0);
    });

    it('should skip default response if it is a reference', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        default: { $ref: '#/components/responses/Error' },
      } as any);

      expect(result).toBeUndefined();
    });

    it('should skip NaN status codes', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        invalid: {
          description: 'Invalid status code',
          content: {
            'application/json': { schema: { type: 'string' } },
          },
        },
        '200': {
          description: 'Success',
          content: {
            'application/json': { schema: { type: 'object' } },
          },
        },
      } as any);

      // Should only have the valid 200 response
      expect(result?.type).toBe('object');
    });

    it('should keep a success response without a schema beside one with a schema', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'application/json': {}, // No schema
          },
        },
        '201': {
          description: 'Created',
          content: {
            'application/json': { schema: { type: 'string' } },
          },
        },
      });

      // The 200 accepts any value; it used to be left out, so only the 201 was described
      expect(result).toEqual({
        anyOf: [
          { description: 'Success', 'x-status-code': 200, 'x-content-type': 'application/json' },
          { type: 'string', description: 'Created', 'x-status-code': 201, 'x-content-type': 'application/json' },
        ],
        description: 'Response can be one of multiple status codes',
      });
    });
  });

  describe('extractResponseSchema()', () => {
    it('should handle response with no content (204 No Content)', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '204': {
          description: 'No Content',
        },
      });

      expect(result).toBeDefined();
      expect(result?.type).toBe('null');
      expect(result?.description).toBe('No Content');
      expect((result as any)['x-status-code']).toBe(204);
    });

    it('should return null for response with content but no schema', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'application/json': {}, // No schema property
          },
        },
      });

      expect(result).toBeUndefined();
    });

    it('should add description from response if schema has none', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Response description',
          content: {
            'application/json': {
              schema: { type: 'object' },
            },
          },
        },
      });

      expect(result?.description).toBe('Response description');
    });

    it('should preserve schema description over response description', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Response description',
          content: {
            'application/json': {
              schema: { type: 'object', description: 'Schema description' },
            },
          },
        },
      });

      expect(result?.description).toBe('Schema description');
    });

    it('should add x-content-type metadata', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'application/json': {
              schema: { type: 'object' },
            },
          },
        },
      });

      expect((result as any)['x-content-type']).toBe('application/json');
    });
  });

  describe('selectContentType()', () => {
    it('should prefer application/json', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'text/plain': { schema: { type: 'string' } },
            'application/json': { schema: { type: 'object' } },
            'application/xml': { schema: { type: 'object' } },
          },
        },
      });

      expect((result as any)['x-content-type']).toBe('application/json');
    });

    it('should prefer application/hal+json over xml', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'application/xml': { schema: { type: 'object' } },
            'application/hal+json': { schema: { type: 'object' } },
          },
        },
      });

      expect((result as any)['x-content-type']).toBe('application/hal+json');
    });

    it('should prefer application/problem+json', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'text/plain': { schema: { type: 'string' } },
            'application/problem+json': { schema: { type: 'object' } },
          },
        },
      });

      expect((result as any)['x-content-type']).toBe('application/problem+json');
    });

    it('should prefer application/xml over text/plain', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'text/plain': { schema: { type: 'string' } },
            'application/xml': { schema: { type: 'object' } },
          },
        },
      });

      expect((result as any)['x-content-type']).toBe('application/xml');
    });

    it('should prefer text/plain over text/html', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'text/html': { schema: { type: 'string' } },
            'text/plain': { schema: { type: 'string' } },
          },
        },
      });

      expect((result as any)['x-content-type']).toBe('text/plain');
    });

    it('should use text/html as last preference', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'text/html': { schema: { type: 'string' } },
            'application/octet-stream': { schema: { type: 'string' } },
          },
        },
      });

      expect((result as any)['x-content-type']).toBe('text/html');
    });

    it('should fallback to first available content type', () => {
      const builder = new ResponseBuilder();
      const result = builder.build({
        '200': {
          description: 'Success',
          content: {
            'application/octet-stream': { schema: { type: 'string' } },
          },
        },
      });

      expect((result as any)['x-content-type']).toBe('application/octet-stream');
    });
  });

  describe('selectPreferredSchema()', () => {
    it('should select exact match from preferred status codes', () => {
      const builder = new ResponseBuilder({
        includeAllResponses: false,
        preferredStatusCodes: [201, 200],
      });
      const result = builder.build({
        '200': {
          description: 'OK',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        '201': {
          description: 'Created',
          content: { 'application/json': { schema: { type: 'string' } } },
        },
      });

      expect((result as any)['x-status-code']).toBe(201);
    });

    it('should fallback to any 2xx response', () => {
      const builder = new ResponseBuilder({
        includeAllResponses: false,
        preferredStatusCodes: [201], // Not in responses
      });
      const result = builder.build({
        '202': {
          description: 'Accepted',
          content: { 'application/json': { schema: { type: 'string' } } },
        },
        '400': {
          description: 'Bad Request',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      });

      expect((result as any)['x-status-code']).toBe(202);
    });

    it('should fallback to any 3xx response if no 2xx', () => {
      const builder = new ResponseBuilder({
        includeAllResponses: false,
        preferredStatusCodes: [200], // Not in responses
      });
      const result = builder.build({
        '301': {
          description: 'Moved Permanently',
          content: { 'application/json': { schema: { type: 'string' } } },
        },
        '400': {
          description: 'Bad Request',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      });

      expect((result as any)['x-status-code']).toBe(301);
    });

    it('should fallback to first response if no 2xx or 3xx', () => {
      const builder = new ResponseBuilder({
        includeAllResponses: false,
        preferredStatusCodes: [200], // Not in responses
      });
      const result = builder.build({
        '400': {
          description: 'Bad Request',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        '500': {
          description: 'Server Error',
          content: { 'application/json': { schema: { type: 'string' } } },
        },
      });

      // Should get the first one (order might vary, but should be one of them)
      expect([400, 500]).toContain((result as any)['x-status-code']);
    });
  });

  describe('includeExamples', () => {
    const responseWith = (mediaExtras: Record<string, unknown>) => ({
      '200': {
        description: 'Success',
        content: {
          'application/json': {
            schema: { type: 'object', properties: { id: { type: 'string' } } },
            ...mediaExtras,
          },
        },
      },
    });

    it('should ignore media-type examples by default', () => {
      const builder = new ResponseBuilder();
      const result = builder.build(responseWith({ example: { id: '1' } }));

      expect((result as any).examples).toBeUndefined();
    });

    it('should include a singular media-type example when enabled', () => {
      const builder = new ResponseBuilder({ includeExamples: true });
      const result = builder.build(responseWith({ example: { id: '1' } }));

      expect((result as any).examples).toEqual([{ id: '1' }]);
    });

    it('should include named media-type examples when enabled', () => {
      const builder = new ResponseBuilder({ includeExamples: true });
      const result = builder.build(
        responseWith({
          examples: {
            first: { value: { id: '1' } },
            second: { value: { id: '2' } },
            ref: { $ref: '#/components/examples/Skipped' },
            noValue: { summary: 'no value key' },
          },
        }),
      );

      expect((result as any).examples).toEqual([{ id: '1' }, { id: '2' }]);
    });

    it('should override schema-level examples with media-type examples', () => {
      const builder = new ResponseBuilder({ includeExamples: true });
      const result = builder.build(
        responseWith({
          schema: { type: 'string', example: 'from-schema' },
          example: 'from-media-type',
        }),
      );

      expect((result as any).examples).toEqual(['from-media-type']);
    });

    it('should keep schema-derived examples when the media type has none', () => {
      const builder = new ResponseBuilder({ includeExamples: true });
      const result = builder.build(responseWith({ schema: { type: 'string', example: 'from-schema' } }));

      expect((result as any).examples).toEqual(['from-schema']);
    });
  });
});

describe('ResponseBuilder schemaConversion limits', () => {
  const responses: any = {
    200: {
      description: 'ok',
      content: {
        'application/json': {
          schema: { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } } } } },
        },
      },
    },
  };

  it('converts without limits by default', () => {
    const schema: any = new ResponseBuilder().build(responses);
    expect(schema.properties.a.properties.b).toEqual({ type: 'string' });
  });

  it('converts only the response it emits when includeAllResponses is false', () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) wide[`f${i}`] = { type: 'string' };
    const withError: any = {
      ...responses,
      400: { description: 'bad', content: { 'application/json': { schema: { type: 'object', properties: wide } } } },
    };

    // Converting the 200 schema charges 8 nodes, the 400 one 23
    const preferred: any = new ResponseBuilder({ includeAllResponses: false }, { maxNodes: 10 }).build(withError);
    expect(preferred['x-status-code']).toBe(200);
    expect(() => new ResponseBuilder({ includeAllResponses: true }, { maxNodes: 10 }).build(withError)).toThrow(
      /maxSchemaNodes/,
    );
  });

  it('applies maxDepth and maxNodes when given', () => {
    const schema: any = new ResponseBuilder({}, { maxDepth: 1 }).build(responses);
    expect(schema.properties.a.properties.b).toEqual({});

    expect(() => new ResponseBuilder({}, { maxNodes: 2 }).build(responses)).toThrow(/maxSchemaNodes/);
  });
});

describe('ResponseBuilder: OpenAPI 3.2 responses (issue #55)', () => {
  const event = {
    type: 'object',
    required: ['data'],
    properties: { data: { type: 'string' }, event: { type: 'string' }, retry: { type: 'integer', minimum: 0 } },
  };
  const sse = (extra: Record<string, unknown> = {}) => ({
    description: 'Events',
    content: { 'text/event-stream': { itemSchema: event, ...extra } },
  });
  const json = (description: string) => ({
    description,
    content: { 'application/json': { schema: { type: 'object', properties: { message: { type: 'string' } } } } },
  });

  describe('summary as the description fallback', () => {
    it('describes a response by its summary when it has no description', () => {
      const builder = new ResponseBuilder();
      expect(builder.build({ 204: { summary: 'Deleted' } } as any)).toEqual({
        type: 'null',
        description: 'Deleted',
        'x-status-code': 204,
      });
      expect(
        builder.build({ 200: { summary: 'A pet', content: { 'application/json': { schema: { type: 'object' } } } } } as any),
      ).toMatchObject({ type: 'object', description: 'A pet', 'x-status-code': 200 });
    });

    it('keeps description first, and ignores one or a summary that is not a string', () => {
      const builder = new ResponseBuilder();
      expect(builder.build({ 204: { description: 'Gone', summary: 'Deleted' } } as any)).toMatchObject({
        description: 'Gone',
      });
      // an empty description is still the description, as before
      expect(builder.build({ 204: { description: '', summary: 'Deleted' } } as any)).toMatchObject({ description: '' });
      // A client refuses a schema whose description is no text
      for (const description of [null, 2024, true, ['Gone'], { text: 'Gone' }]) {
        for (const status of [200, 204]) {
          const content = { 'application/json': { schema: { type: 'object' } } };
          const response = { description, summary: 'Deleted', ...(status === 200 && { content }) };
          expect(builder.build({ [status]: response } as any)).toMatchObject({ description: 'Deleted' });
          expect(builder.build({ [status]: { ...response, summary: undefined } } as any)?.description).toBeUndefined();
        }
      }
      const noText: any = builder.build({ 204: { summary: { text: 'x' } } } as any);
      expect(noText.description).toBeUndefined();
      expect('description' in noText).toBe(true);
    });
  });

  describe('buildStream', () => {
    it('returns undefined without responses, or when no chosen media type declares itemSchema', () => {
      const builder = new ResponseBuilder();
      expect(builder.buildStream(undefined)).toBeUndefined();
      expect(builder.buildStream('x' as any)).toBeUndefined();
      expect(builder.buildStream({ 200: json('ok') } as any)).toBeUndefined();
      expect(
        builder.buildStream({
          200: { description: 'no content' },
          201: null,
          202: { $ref: '#/components/responses/Stream' },
          203: { description: 'x', content: [] },
          204: { description: 'x', content: {} },
          205: { description: 'x', content: { 'text/event-stream': 'junk' } },
          206: { description: 'x', content: { 'text/event-stream': { itemSchema: 'a string' } } },
          207: { description: 'x', content: { 'text/event-stream': { itemSchema: null } } },
          208: { description: 'x', content: { 'text/event-stream': { itemSchema: [event] } } },
          nope: sse(),
        } as any),
      ).toBeUndefined();
    });

    it('converts the item schema of the chosen media type, and never adds it to build()', () => {
      const builder = new ResponseBuilder();
      const responses = { 200: sse() } as any;
      expect(builder.build(responses)).toBeUndefined();
      expect(builder.buildStream(responses)).toEqual({
        statusCode: 200,
        contentType: 'text/event-stream',
        itemSchema: event,
      });
    });

    it('reads a media type with both schema and itemSchema both ways', () => {
      const builder = new ResponseBuilder();
      const responses = {
        200: {
          description: 'Lines',
          content: { 'application/jsonl': { schema: { type: 'array', items: { type: 'integer' } }, itemSchema: { type: 'integer' } } },
        },
      } as any;
      expect(builder.build(responses)).toMatchObject({ type: 'array', 'x-content-type': 'application/jsonl' });
      expect(builder.buildStream(responses)).toEqual({
        statusCode: 200,
        contentType: 'application/jsonl',
        itemSchema: { type: 'integer' },
      });
    });

    it('chooses the stream media type apart from the output schema one: JSON next to SSE gives both', () => {
      const responses = {
        200: { description: 'x', content: { 'application/json': { schema: { type: 'object' } }, 'text/event-stream': { itemSchema: event } } },
      } as any;
      const builder = new ResponseBuilder();
      expect(builder.build(responses)).toMatchObject({ type: 'object', 'x-content-type': 'application/json' });
      expect(builder.buildStream(responses)).toEqual({ statusCode: 200, contentType: 'text/event-stream', itemSchema: event });
    });

    it('takes the first media type with itemSchema in document order, whatever the media type', () => {
      const stream = (content: Record<string, unknown>) =>
        new ResponseBuilder().buildStream({ 200: { description: 'x', content } } as any)?.contentType;
      const item = { itemSchema: { type: 'string' } };
      // no preference for any media type: the first listed wins
      expect(stream({ 'text/event-stream': item, 'application/jsonl': item })).toBe('text/event-stream');
      expect(stream({ 'application/jsonl': item, 'text/event-stream': item, 'application/json': {} })).toBe('application/jsonl');
      expect(stream({ 'multipart/mixed': item, 'application/x-ndjson': item, 'application/jsonl': item })).toBe('multipart/mixed');
      expect(stream({ 'application/geo+json-seq': item, 'application/json-seq': item })).toBe('application/geo+json-seq');
      // the key is reported as written, with its parameters and case
      expect(stream({ 'Text/Event-Stream; charset=utf-8': item, 'application/jsonl': item })).toBe(
        'Text/Event-Stream; charset=utf-8',
      );
      // two vendor media types: the first
      expect(stream({ 'application/vnd.acme.events+json': item, 'application/vnd.acme.rows+json': item })).toBe(
        'application/vnd.acme.events+json',
      );
      // an unknown media type before a well-known sequential one still wins
      expect(stream({ 'application/x-custom-stream': item, 'multipart/mixed': item })).toBe('application/x-custom-stream');
    });

    it('skips media types without itemSchema, wherever they are listed', () => {
      const stream = (content: Record<string, unknown>) =>
        new ResponseBuilder().buildStream({ 200: { description: 'x', content } } as any)?.contentType;
      const item = { itemSchema: { type: 'string' } };
      expect(stream({ 'application/json': {}, 'application/x-a': item, 'application/x-b': item })).toBe('application/x-a');
      expect(stream({ 'text/event-stream': { schema: { type: 'string' } }, 'application/jsonl': item })).toBe('application/jsonl');
      expect(stream({ 'application/json': { schema: { type: 'object' } }, 'text/event-stream': item })).toBe('text/event-stream');
    });

    it('prefers a stream like includeAllResponses: false prefers a schema, and default only as a fallback', () => {
      const responses = {
        201: { description: 'x', content: { 'application/x-ndjson': { itemSchema: { type: 'string' } } } },
        200: sse(),
        400: { description: 'x', content: { 'text/event-stream': { itemSchema: { type: 'number' } } } },
        default: { description: 'x', content: { 'application/json-seq': { itemSchema: { type: 'boolean' } } } },
      } as any;
      expect(new ResponseBuilder().buildStream(responses)).toMatchObject({ statusCode: 200 });
      expect(new ResponseBuilder({ preferredStatusCodes: [201] }).buildStream(responses)).toMatchObject({
        statusCode: 201,
        contentType: 'application/x-ndjson',
      });
      expect(new ResponseBuilder().buildStream({ 400: responses[400], default: responses.default })).toMatchObject({
        statusCode: 400,
      });
      expect(new ResponseBuilder().buildStream({ default: responses.default, 204: { description: 'x' } })).toEqual({
        statusCode: 0,
        contentType: 'application/json-seq',
        itemSchema: { type: 'boolean' },
      });
      expect(new ResponseBuilder().buildStream({ default: null } as any)).toBeUndefined();
    });

    it('accepts a boolean item schema and applies the conversion limits', () => {
      const boolean = { 200: { description: 'x', content: { 'multipart/mixed': { itemSchema: true } } } } as any;
      expect(new ResponseBuilder().buildStream(boolean)?.itemSchema).toEqual({});
      // `false`: no item is valid
      const never = { 200: { description: 'x', content: { 'multipart/mixed': { itemSchema: false } } } } as any;
      expect(new ResponseBuilder().buildStream(never)?.itemSchema).toEqual({ not: {} });

      const deep = { 200: sse({ itemSchema: { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } } } } } }) } as any;
      expect((new ResponseBuilder({}, { maxDepth: 1 }).buildStream(deep)?.itemSchema as any).properties.a.properties.b).toEqual({});
      expect(() => new ResponseBuilder({}, { maxNodes: 2 }).buildStream(deep)).toThrow(/maxSchemaNodes/);
    });
  });
});

describe('ResponseBuilder: boolean response schemas', () => {
  const json = (schema: unknown, description = 'x') => ({ description, content: { 'application/json': { schema } } });

  it('builds { not: {} } for a response whose schema is false, and {} for true', () => {
    expect(new ResponseBuilder().build({ 200: json(false, 'never') } as any)).toEqual({
      not: {},
      'x-status-code': 200,
      description: 'never',
      'x-content-type': 'application/json',
    });
    expect(new ResponseBuilder().build({ 200: json(true, 'any') } as any)).toEqual({
      'x-status-code': 200,
      description: 'any',
      'x-content-type': 'application/json',
    });
  });

  it('keeps a false response among the candidates, so it is preferred like any other', () => {
    const responses = { 200: json(false), 404: json({ type: 'object' }) } as any;
    expect(new ResponseBuilder({ includeAllResponses: false }).build(responses)).toMatchObject({
      not: {},
      'x-status-code': 200,
    });
    const union = new ResponseBuilder().build(responses) as any;
    expect(union.anyOf.map((variant: any) => variant['x-status-code'])).toEqual([200, 404]);
    expect(union.anyOf[0].not).toEqual({});
  });
});

// "Content transferred in binary (octet-stream) MAY omit `schema`", "Arbitrary JSON without constraints ...:
// application/json: {}"; "These examples apply to either input payloads of file uploads or response payloads"
// (OpenAPI 3.1.1 4.8.14.3, 3.2.0 4.14.7). In 3.0.4 `schema` is not required (4.7.14.1).
describe('ResponseBuilder: a success or redirect the document does not describe accepts any value', () => {
  const problem = { type: 'object', required: ['title'], properties: { title: { type: 'string' } } };
  const error = { description: 'Error', content: { 'application/json': { schema: problem } } };
  const open = (content: unknown = { 'application/json': {} }) => ({ description: 'OK', content });
  const build = (responses: unknown, options?: any) => new ResponseBuilder(options).build(responses as any) as any;
  const statuses = (responses: unknown, options?: any) => new ResponseBuilder(options).statuses(responses as any);
  const OPEN_200 = { description: 'OK', 'x-status-code': 200, 'x-content-type': 'application/json' };

  it('is a variant beside an error with a schema (the output schema used to describe only the error)', () => {
    const responses = { 200: open(), 404: error };

    expect(build(responses)).toEqual({
      anyOf: [OPEN_200, { ...problem, description: 'Error', 'x-status-code': 404, 'x-content-type': 'application/json' }],
      description: 'Response can be one of multiple status codes',
    });
    expect(statuses(responses)).toEqual([200, 404]);
  });

  it('is a variant beside a response without content (which used to leave null alone)', () => {
    const responses = { 200: open({ 'image/png': {} }), 204: { description: 'None' } };

    expect(build(responses).anyOf).toEqual([
      { description: 'OK', 'x-status-code': 200, 'x-content-type': 'image/png' },
      { type: 'null', description: 'None', 'x-status-code': 204 },
    ]);
  });

  it.each([
    ['201', 201],
    ['299', 299],
    ['2XX', '2XX'],
    ['2xx', '2XX'],
    ['302', 302],
    ['3XX', '3XX'],
  ])('holds for the key %s', (key, status) => {
    expect(build({ [key]: open(), 500: error }).anyOf.map((variant: any) => variant['x-status-code']).sort()).toEqual([status, 500].sort());
  });

  it.each([['100'], ['404'], ['4XX'], ['5XX'], ['default']])('does not hold for %s, whose variant would accept every success', (key) => {
    const responses = { 201: { description: 'Created', content: { 'application/json': { schema: { type: 'string' } } } }, [key]: open() };

    expect(build(responses)).toMatchObject({ type: 'string', 'x-status-code': 201 });
    expect(statuses(responses)).toEqual([201]);
    expect(build({ [key]: open() })).toBeUndefined();
  });

  it('gives no output schema when it is all there is, as before, with one response or several', () => {
    for (const responses of [{ 200: open() }, { 200: open(), 201: open({ 'application/pdf': {} }) }, { 200: open(), 404: open() }]) {
      expect(build(responses)).toBeUndefined();
      expect(statuses(responses)).toEqual([]);
    }
  });

  it('is a response like any other for `default`, which counts only when no other response is read', () => {
    const responses = { 200: open(), default: error };

    // the output schema used to be the error's
    expect(build(responses)).toBeUndefined();
    expect(statuses(responses)).toEqual([]);
    expect(build({ default: error })).toMatchObject({ ...problem, 'x-status-code': 0 });
  });

  it('is preferred like any other with includeAllResponses: false: no output schema instead of an error', () => {
    const responses = { 200: open(), 404: error };

    expect(build(responses, { includeAllResponses: false })).toBeUndefined();
    expect(statuses(responses, { includeAllResponses: false })).toEqual([]);
    // the error when the caller prefers it, and a success with a schema when that is preferred
    expect(build(responses, { includeAllResponses: false, preferredStatusCodes: [404] })).toMatchObject({ 'x-status-code': 404 });
    expect(build({ 200: open(), 204: { description: 'None' } }, { includeAllResponses: false, preferredStatusCodes: [204] })).toMatchObject({ type: 'null' });
  });

  it.each([
    ['no value (YAML `application/json:`)', { 'application/json': null }],
    ['a schema that is null', { 'application/json': { schema: null } }],
    ['only examples', { 'application/json': { examples: { a: { value: 1 } } } }],
  ])('reads a media type with %s as one without a schema', (_label, content) => {
    expect(build({ 200: open(content), 404: error }).anyOf[0]).toEqual(OPEN_200);
  });

  it('keeps its media type examples when they are asked for', () => {
    const content = { 'application/json': { example: { any: 1 } } };

    expect(build({ 200: open(content), 404: error }, { includeExamples: true }).anyOf[0]).toEqual({ ...OPEN_200, examples: [{ any: 1 }] });
    expect(build({ 200: open({ 'application/json': null }), 404: error }, { includeExamples: true }).anyOf[0]).toEqual(OPEN_200);
  });

  it.each([
    ['only itemSchema: a stream', { 'text/event-stream': { itemSchema: { type: 'string' } } }],
    ['only itemSchema, read as JSON', { 'application/json': { itemSchema: { type: 'string' } } }],
  ])('leaves out a success response with %s, as before', (_label, content) => {
    const responses = { 200: open(content), 404: error };

    expect(build(responses)).toMatchObject({ ...problem, 'x-status-code': 404 });
    expect(statuses(responses)).toEqual([404]);
    expect(build({ 200: open(content) })).toBeUndefined();
  });

  // What such a response answers is not known, and an output schema without it would refuse the answer
  it.each([200, 302])('is what a %i is whose description was not read', (status) => {
    const reference = { $ref: 'https://api.example.com/responses.json#/Pet' };
    const unread: Array<[unknown, object]> = [
      [{ ...reference, description: 'A pet' }, { description: 'A pet', 'x-status-code': status }],
      [reference, { 'x-status-code': status }],
      [open({ 'application/json': reference }), { ...OPEN_200, 'x-status-code': status }],
      [open('text/plain'), { description: 'OK', 'x-status-code': status }],
      [open({ 'application/json': { itemSchema: 'text' } }), { ...OPEN_200, 'x-status-code': status }],
    ];
    for (const [response, variant] of unread) {
      const responses = { [status]: response, 404: error };
      expect(build(responses).anyOf).toEqual([variant, expect.objectContaining({ 'x-status-code': 404 })]);
      expect(statuses(responses)).toEqual([status, 404]);
      expect(build({ [status]: response })).toBeUndefined();
      expect(build(responses, { includeAllResponses: false })).toBeUndefined();
    }
  });

  it('is not what a response with an empty content is: that one has no body, as without content', () => {
    for (const status of [200, 204, 302, 404]) {
      const empty = { [status]: open({}), 400: error };
      expect(build(empty)).toEqual(build({ [status]: { description: 'OK' }, 400: error }));
      expect(build(empty).anyOf).toContainEqual({ type: 'null', description: 'OK', 'x-status-code': status });
      expect(statuses(empty)).toEqual([status, 400].sort());
    }
    expect(build({ default: open({}) })).toEqual({ type: 'null', description: 'OK', 'x-status-code': 0 });
  });

  it('reads the media type it always read: the preferred one, without a schema too', () => {
    const responses = { 200: open({ 'text/csv': { schema: { type: 'string' } }, 'application/json': {} }), 404: error };

    expect(build(responses).anyOf[0]).toEqual(OPEN_200);
    // a stream beside it is reported apart, as before
    const both = { 200: open({ 'application/json': {}, 'text/event-stream': { itemSchema: { type: 'string' } } }), 404: error };
    expect(build(both).anyOf[0]).toEqual(OPEN_200);
    expect(new ResponseBuilder().buildStream(both as any)).toMatchObject({ statusCode: 200, contentType: 'text/event-stream' });
  });
});

describe('ResponseBuilder: response status ranges', () => {
  const json = (type: string) => ({ description: type, content: { 'application/json': { schema: { type } } } });
  const status = (builder: ResponseBuilder, responses: Record<string, unknown>) =>
    (builder.build(responses as any) as any)?.['x-status-code'];
  const preferred = (responses: Record<string, unknown>, preferredStatusCodes?: number[]) =>
    status(new ResponseBuilder({ includeAllResponses: false, preferredStatusCodes }), responses);

  it('keeps a range key as an upper-cased string, in any case it is written', () => {
    for (const key of ['2XX', '2xx', '2xX', '2Xx']) expect(status(new ResponseBuilder(), { [key]: json('string') })).toBe('2XX');
    for (const digit of ['1', '3', '4', '5']) {
      expect(status(new ResponseBuilder(), { [`${digit}XX`]: json('string') })).toBe(`${digit}XX`);
    }
    const union = new ResponseBuilder().build({ 200: json('object'), '4XX': json('string'), default: json('number') } as any) as any;
    expect(union.anyOf.map((variant: any) => variant['x-status-code'])).toEqual([200, '4XX']);
  });

  it('skips any other key: neither a code from 100 to 599 nor a range', () => {
    for (const key of ['6XX', '0XX', '20X', '2XXX', 'XX', '600', '099']) {
      expect(new ResponseBuilder().build({ [key]: json('string') } as any)).toBeUndefined();
    }
  });

  it('prefers an explicit code over the range of its class', () => {
    expect(preferred({ '2XX': json('string'), 200: json('object') })).toBe(200);
    // A preferred explicit code wins even over a range covering an earlier preference
    expect(preferred({ '2XX': json('string'), 201: json('object') })).toBe(201);
    // Without preferences, an explicit 2xx before the 2XX range, an explicit 3xx before 3XX
    expect(preferred({ '2XX': json('string'), 299: json('object') }, [])).toBe(299);
    expect(preferred({ '3XX': json('string'), 302: json('object'), '4XX': json('number') }, [])).toBe(302);
  });

  it('lets a range stand for a preferred code when no explicit code matches', () => {
    // A success range is preferred over an explicit error
    expect(preferred({ 500: json('object'), '2XX': json('string') })).toBe('2XX');
    expect(preferred({ 302: json('object'), '2XX': json('string') })).toBe('2XX');
    // The range covering the earliest preference
    expect(preferred({ '3XX': json('string'), '2XX': json('object') }, [301, 200])).toBe('3XX');
    // A range with no preference is still a success, then a redirect
    expect(preferred({ 404: json('object'), '3XX': json('string') }, [])).toBe('3XX');
    expect(preferred({ '5XX': json('object'), '2XX': json('string') }, [])).toBe('2XX');
    // Neither: the first
    expect(preferred({ '5XX': json('object'), '4XX': json('string') })).toBe('5XX');
    // A preference that is not a whole status code covers no range
    expect(preferred({ '4XX': json('object'), '2XX': json('string') }, [200.5, 404])).toBe('4XX');
  });

  // The order, one rule per row: a preferred explicit code; any explicit 2xx;
  // a range covering a preferred code, else 2XX; an explicit 3xx, else 3XX; the first
  it.each<[string, Record<string, unknown>, number[] | undefined, number | string]>([
    ['an explicit code wins over a range of its class that covers a preference', { 299: 0, '2XX': 0 }, undefined, 299],
    ['the same, whatever the key order', { '2XX': 0, 299: 0 }, undefined, 299],
    ['a preferred explicit code before any other explicit 2xx', { 299: 0, 201: 0, '2XX': 0 }, undefined, 201],
    ['an explicit 2xx before a range covering a preferred error', { '4XX': 0, 250: 0 }, [404], 250],
    ['the first explicit 2xx in key order (integer keys ascending)', { 299: 0, 250: 0, '2XX': 0 }, undefined, 250],
    ['a range covering a preference when no explicit 2xx exists', { 302: 0, '2XX': 0 }, undefined, '2XX'],
    ['a range covering the earliest preference', { '4XX': 0, '2XX': 0, 500: 0 }, [404, 200], '4XX'],
    ['the 2XX range when no range covers a preference', { 302: 0, '2XX': 0 }, [404], '2XX'],
    ['the 2XX range before an explicit redirect', { 301: 0, '2XX': 0 }, [], '2XX'],
    ['an explicit redirect before the 3XX range', { '3XX': 0, 304: 0 }, [], 304],
    ['the 3XX range when nothing else matches', { 500: 0, '3XX': 0 }, [], '3XX'],
    ['the first candidate otherwise', { 503: 0, '4XX': 0 }, [], 503],
    // Where an explicit code does NOT beat the range of its class (JSDoc of selectPreferredResponse)
    ['an explicit 2xx over 2XX, whatever the preferences', { 299: 0, '2XX': 0 }, [201], 299],
    ['the 3XX range covering a preference over an explicit 3xx', { 399: 0, '3XX': 0 }, [301], '3XX'],
    ['an explicit 3xx over 3XX when no range covers a preference', { 399: 0, '3XX': 0 }, undefined, 399],
    ['the 4XX range covering a preference over an explicit 4xx', { 499: 0, '4XX': 0 }, [404], '4XX'],
    ['an explicit 4xx over 4XX only as the first in key order', { '4XX': 0, 499: 0 }, undefined, 499],
  ])('selects %s', (_label, keys, preferredStatusCodes, expected) => {
    const responses = Object.fromEntries(Object.keys(keys).map((key) => [key, json('object')]));
    expect(preferred(responses, preferredStatusCodes)).toBe(expected);
    // The streamed response is chosen by the same rules
    const sse = { description: 's', content: { 'text/event-stream': { itemSchema: { type: 'string' } } } };
    const streams = Object.fromEntries(Object.keys(keys).map((key) => [key, sse]));
    expect(new ResponseBuilder({ preferredStatusCodes }).buildStream(streams as any)?.statusCode).toBe(expected);
  });

  it('selects and reports a streamed range response the same way', () => {
    const sse = (type: string) => ({ description: type, content: { 'text/event-stream': { itemSchema: { type } } } });
    expect(new ResponseBuilder().buildStream({ 500: sse('number'), '2xx': sse('string') } as any)).toEqual({
      statusCode: '2XX',
      contentType: 'text/event-stream',
      itemSchema: { type: 'string' },
    });
    expect(new ResponseBuilder().buildStream({ '2XX': sse('number'), 200: sse('string') } as any)?.statusCode).toBe(200);
  });
});

// OpenAPI: a writeOnly property "MAY be sent as part of a request but SHOULD NOT be sent as part of the response"
describe('ResponseBuilder: an example shows no writeOnly value', () => {
  /** A schema that contains itself: the converted one ends at the second `manager` */
  const user: any = { type: 'object', properties: { name: {}, password: { type: 'string', writeOnly: true } } };
  user.properties.manager = user;
  const full = {
    name: 'a',
    password: '1',
    manager: { name: 'b', password: '2', manager: { name: 'c', password: '3' } },
  };
  const readable = { name: 'a', manager: { name: 'b', manager: { name: 'c' } } };
  const json = (media: object) => ({ description: 'x', content: { 'application/json': media } });
  const build = (responses: object, options = {}, limits = {}) =>
    new ResponseBuilder(options, limits).build(responses as any) as any;

  it('at any depth, also below the end of the converted schema', () => {
    const schema = { ...user, example: full };
    expect(build({ 200: json({ schema }) }).examples).toEqual([readable]);
    expect(build({ 200: json({ schema }) }, {}, { maxDepth: 1 }).examples).toEqual([readable]);
    const list = { type: 'array', items: user };
    expect(build({ 200: json({ schema: list, example: [full] }) }, { includeExamples: true }).examples).toEqual([
      [readable],
    ]);
    const { anyOf } = build({ 200: json({ schema }), 404: json({ schema: { ...list, example: [full] } }) });
    expect(anyOf.map((variant: any) => variant.examples)).toEqual([[readable], [[readable]]]);
    // The document keeps its example, and a request may show one
    expect(full.manager.password).toBe('2');
  });

  it('of the items of a stream', () => {
    const responses = {
      200: { description: 'x', content: { 'text/event-stream': { itemSchema: { ...user, example: full } } } },
    };
    expect(new ResponseBuilder().buildStream(responses as any)?.itemSchema.examples).toEqual([readable]);
  });

  it('and where none is marked, or nothing says what it is, it stays as it is', () => {
    const schema = { type: 'object', properties: { name: {} }, example: full };
    expect(build({ 200: json({ schema }) }).examples).toEqual([full]);
    expect(build({ 200: json({ example: full }), 404: json({ schema }) }, { includeExamples: true }).anyOf[0]).toEqual({
      description: 'x',
      examples: [full],
      'x-content-type': 'application/json',
      'x-status-code': 200,
    });
    // `examples` that is no list is a mistake in the schema, which is left out
    expect(build({ 200: json({ schema: { type: 'object', examples: 'no list' } }) })).not.toHaveProperty('examples');
  });

  it('and is left out when it takes too long to read, which the result says', () => {
    const list = { type: 'array', items: user, example: Array.from({ length: 200 }, () => full) };
    const limits = { maxNodes: 40 };
    const one = build({ 200: json({ schema: list }) }, {}, limits);
    expect(one).not.toHaveProperty('examples');
    expect(hasLostExamples(one)).toBe(true);
    // All responses of an operation together
    const all = build({ 200: json({ schema: { ...user, example: full } }), 404: json({ schema: list }) }, {}, limits);
    expect(all.anyOf.map((variant: any) => variant.examples)).toEqual([[readable], undefined]);
    expect(hasLostExamples(all)).toBe(true);
    const stream = { 200: { description: 'x', content: { 'text/event-stream': { itemSchema: list } } } };
    const items = new ResponseBuilder({}, limits).buildStream(stream as any)!.itemSchema;
    expect(items).not.toHaveProperty('examples');
    expect(hasLostExamples(items)).toBe(true);
    expect(hasLostExamples(build({ 200: json({ schema: list }) }))).toBe(false);
  });
});
