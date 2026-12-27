/**
 * ParameterResolver: parameter `content`, OpenAPI 3.2 whole-query
 * parameters, path-level/operation-level merging, and Example Object
 * `dataValue` (issue #55). The older resolver behaviour is covered in
 * generator.spec.ts ('ParameterResolver').
 */
import Ajv2020 from 'ajv/dist/2020';
import {
  ParameterResolver,
  analyzeParameters,
  collectExampleValues,
  describeContentWithoutSchema,
  isJsonMediaType,
  readParameterContent,
  selectRequestMediaType,
} from '../parameter-resolver';
import Ajv2020 from 'ajv/dist/2020';
import { GenerationError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { buildHttpRequest } from '../request-builder';

const resolve = (operation: Record<string, unknown>, pathParameters?: unknown[], options = {}) =>
  new ParameterResolver(undefined, options).resolve(operation, pathParameters as any);

describe('selectRequestMediaType', () => {
  it('prefers the request media types in order, else takes the first key', () => {
    expect(selectRequestMediaType({ 'text/plain': {}, 'application/xml': {} })).toBe('application/xml');
    expect(selectRequestMediaType({ 'multipart/form-data': {}, 'application/x-www-form-urlencoded': {} })).toBe(
      'application/x-www-form-urlencoded',
    );
    expect(selectRequestMediaType({ 'text/csv': {}, 'application/yaml': {} })).toBe('text/csv');
    // a preferred key without a value is passed over, as for request bodies
    expect(selectRequestMediaType({ 'text/csv': {}, 'application/json': null })).toBe('text/csv');
    expect(selectRequestMediaType({})).toBeUndefined();
  });

  // buildHttpRequest writes an object as JSON text whatever the media type, so XML is only right for a caller's own text
  describe('takes a JSON media type before XML, however it is written', () => {
    it.each([
      ['application/json; charset=utf-8'],
      ['application/json;charset=utf-8'],
      ['Application/JSON'],
      ['application/vnd.api+json'],
      ['application/problem+json; charset=utf-8'],
    ])('%s', (json) => {
      for (const xml of ['application/xml', 'text/xml', 'application/xml; charset=utf-8', 'application/soap+xml']) {
        expect(selectRequestMediaType({ [xml]: {}, [json]: {} })).toBe(json);
        expect(selectRequestMediaType({ [json]: {}, [xml]: {} })).toBe(json);
      }
    });

    it('the first of several in the document, application/json itself still before them', () => {
      const xml = { 'application/xml': {} };
      expect(selectRequestMediaType({ ...xml, 'application/hal+json': {}, 'application/json; charset=utf-8': {} })).toBe('application/hal+json');
      expect(selectRequestMediaType({ ...xml, 'application/hal+json': {}, 'application/json': {} })).toBe('application/json');
    });

    it('and changes nothing else', () => {
      const json = { 'application/vnd.api+json': {} };
      // a form comes before XML, so XML is not what is replaced
      expect(selectRequestMediaType({ ...json, 'application/x-www-form-urlencoded': {}, 'application/xml': {} })).toBe('application/x-www-form-urlencoded');
      expect(selectRequestMediaType({ ...json, 'multipart/form-data': {} })).toBe('multipart/form-data');
      expect(selectRequestMediaType({ ...json, 'text/plain': {} })).toBe('text/plain');
      expect(selectRequestMediaType({ 'text/csv': {}, ...json })).toBe('text/csv');
      expect(selectRequestMediaType({ 'image/svg+xml': {}, ...json })).toBe('image/svg+xml');
      // not JSON for the builder, a range, or no value
      for (const other of [{ 'text/json': {} }, { 'application/jsonl': {} }, { 'application/*+json': {} }, { 'application/hal+json': null }]) {
        expect(selectRequestMediaType({ 'application/xml': {}, ...other })).toBe('application/xml');
      }
    });
  });
});

describe('isJsonMediaType', () => {
  it('recognises application/json and application/*+json, ignoring parameters and case', () => {
    for (const mediaType of ['application/json', 'APPLICATION/JSON; charset=utf-8', 'application/vnd.api+json']) {
      expect(isJsonMediaType(mediaType)).toBe(true);
    }
    for (const mediaType of [
      'text/json',
      'text/foo+json',
      'application/jsonl',
      'application/json-seq',
      'application/x-ndjson',
      'text/plain',
      'json',
      '',
    ]) {
      expect([mediaType, isJsonMediaType(mediaType)]).toEqual([mediaType, false]);
    }
  });
});

/**
 * What a `content` parameter without a schema is, by the media type's class:
 * the same classification `buildHttpRequest` serializes by (request-builder
 * spec, 'one media-type classification ...').
 */
const SCHEMA_WITHOUT_MEDIA_SCHEMA = [
  ['application/json', {}, 'the value is unconstrained'],
  ['application/json; charset=utf-8', {}, 'the value is unconstrained'],
  ['Application/JSON', {}, 'the value is unconstrained'],
  ['application/problem+json', {}, 'the value is unconstrained'],
  ['text/json', { type: 'string' }, 'the value is read as a string'],
  ['application/x-www-form-urlencoded', { type: 'object' }, 'the value is read as an object'],
  ['application/x-www-form-urlencoded; charset=utf-8', { type: 'object' }, 'the value is read as an object'],
  ['text/plain', { type: 'string' }, 'the value is read as a string'],
  ['application/xml', { type: 'string' }, 'the value is read as a string'],
  ['', { type: 'string' }, 'the value is read as a string'],
] as const;

describe('describeContentWithoutSchema', () => {
  it.each(SCHEMA_WITHOUT_MEDIA_SCHEMA)('says what %j becomes without a schema', (mediaType, _schema, reading) => {
    expect(describeContentWithoutSchema(mediaType)).toBe(reading);
  });

  it('reads a value that is not a string as a string', () => {
    expect(describeContentWithoutSchema(42 as any)).toBe('the value is read as a string');
    expect(isJsonMediaType(undefined as any)).toBe(false);
  });
});

describe('readParameterContent', () => {
  it('tells absent, invalid and empty content apart from a media type', () => {
    expect(readParameterContent({ name: 'a' })).toEqual({ kind: 'absent' });
    expect(readParameterContent({ content: null })).toEqual({ kind: 'absent' });
    expect(readParameterContent({ content: 'application/json' })).toEqual({ kind: 'invalid', value: 'application/json' });
    expect(readParameterContent({ content: [] })).toEqual({ kind: 'invalid', value: [] });
    expect(readParameterContent({ content: {} })).toEqual({ kind: 'empty' });
    expect(readParameterContent(null)).toEqual({ kind: 'absent' });
  });

  it('reads the only media type, or picks one of several by preference', () => {
    const media = { schema: { type: 'object' } };
    expect(readParameterContent({ content: { 'application/json': media } })).toEqual({
      kind: 'media',
      mediaType: 'application/json',
      media,
      count: 1,
    });
    expect(readParameterContent({ content: { 'text/csv': {}, 'text/plain': media, 'a/b': {} } })).toEqual({
      kind: 'media',
      mediaType: 'text/plain',
      media,
      count: 3,
    });
    // a media type that is not an object has no Media Type Object
    expect(readParameterContent({ content: { 'text/csv': 'x' } })).toEqual({
      kind: 'media',
      mediaType: 'text/csv',
      media: undefined,
      count: 1,
    });
  });

  it('reads own properties only', () => {
    const inherited = Object.create({ content: { 'application/json': {} } });
    expect(readParameterContent(inherited)).toEqual({ kind: 'absent' });
    const content = Object.create({ 'application/json': { schema: {} } });
    content['text/plain'] = {};
    expect(readParameterContent({ content })).toMatchObject({ mediaType: 'text/plain', count: 1 });
  });
});

describe('analyzeParameters', () => {
  const p = (name: unknown, location: unknown, extra: Record<string, unknown> = {}) => ({ name, in: location, ...extra });
  const shape = (analysis: ReturnType<typeof analyzeParameters>) =>
    analysis.effective.map((slot) => `${slot.level}:${slot.index}`);

  it('lets an operation parameter override the path-level one with the same name and location', () => {
    const analysis = analyzeParameters(
      [p('id', 'path'), p('limit', 'query'), p('limit', 'header')],
      [p('limit', 'query', { schema: { type: 'integer' } }), p('q', 'query')],
    );
    expect(shape(analysis)).toEqual(['path:0', 'path:2', 'operation:0', 'operation:1']);
    expect(analysis.duplicates).toEqual([]);
    expect(analysis.querystring).toBeUndefined();
  });

  it('keeps the last of several in one list, reporting each one dropped against the one kept', () => {
    const analysis = analyzeParameters(
      [p('a', 'query'), p('a', 'query'), p('b', 'query')],
      [p('a', 'query'), p('c', 'query'), p('c', 'query'), p('c', 'query')],
    );
    expect(shape(analysis)).toEqual(['path:2', 'operation:0', 'operation:3']);
    expect(
      analysis.duplicates.map(({ dropped, kept }) => [`${dropped.level}:${dropped.index}`, `${kept.level}:${kept.index}`]),
    ).toEqual([
      ['path:0', 'path:1'],
      ['operation:1', 'operation:3'],
      ['operation:2', 'operation:3'],
    ]);
  });

  it('never merges an entry without a string name and location, keeping it in place', () => {
    const ref = { $ref: '#/components/parameters/P' };
    const analysis = analyzeParameters(
      [ref, null, 'x', p(5, 'query'), p('a', undefined)],
      [ref, null, p(5, 'query'), p('a', undefined)],
    );
    expect(shape(analysis)).toEqual([
      'path:0',
      'path:1',
      'path:2',
      'path:3',
      'path:4',
      'operation:0',
      'operation:1',
      'operation:2',
      'operation:3',
    ]);
    expect(analysis.duplicates).toEqual([]);
  });

  it('matches header names in any case, for overrides and duplicates, and other names exactly', () => {
    const analysis = analyzeParameters(
      [p('X-Id', 'header'), p('id', 'query'), p('Trace', 'cookie')],
      [p('x-id', 'header'), p('ID', 'query'), p('trace', 'cookie'), p('X-A', 'header'), p('x-a', 'header')],
    );
    expect(shape(analysis)).toEqual([
      'path:1',
      'path:2',
      'operation:0',
      'operation:1',
      'operation:2',
      'operation:4',
    ]);
    expect(analysis.duplicates.map(({ dropped, kept }) => [dropped.index, kept.index])).toEqual([[3, 4]]);
  });

  it('keys by name and location with no prototype lookups', () => {
    const analysis = analyzeParameters(
      [p('__proto__', 'query'), p('constructor', 'query'), p('toString', 'header')],
      [p('__proto__', 'query'), p('constructor', 'query', { x: 1 }), p('hasOwnProperty', 'query')],
    );
    expect(shape(analysis)).toEqual(['path:2', 'operation:0', 'operation:1', 'operation:2']);
    expect(Object.prototype).not.toHaveProperty('x');
  });

  it('stays linear on thousands of parameters with long names', () => {
    // Keys of one long length would share a hash bucket; the bounded key spreads them
    const long = 'n'.repeat(1_000);
    const many = Array.from({ length: 3_000 }, (_, i) => p(`${long}${String(i).padStart(5, '0')}`, 'query'));
    const started = Date.now();
    const analysis = analyzeParameters(many, many);
    expect(analysis.effective).toHaveLength(3_000);
    expect(analysis.effective.every((slot) => slot.level === 'operation')).toBe(true);
    // generous: instrumented for coverage it takes about a second
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  describe('querystring rules', () => {
    const qs = (name: string, extra: Record<string, unknown> = { content: { 'application/json': {} } }) =>
      p(name, 'querystring', extra);

    it('accepts one querystring parameter, the operation overriding a path-level one', () => {
      expect(analyzeParameters([qs('q')], [qs('q')]).querystring).toBeUndefined();
      expect(analyzeParameters([qs('q'), p('h', 'header')], []).querystring).toBeUndefined();
    });

    it('reports more than one, across levels', () => {
      expect(analyzeParameters([qs('q')], [qs('r')]).querystring).toEqual({
        code: 'MULTIPLE_QUERYSTRING_PARAMETERS',
        slot: { parameter: qs('r'), level: 'operation', index: 0 },
        querystrings: 2,
      });
    });

    it('reports a querystring parameter with query parameters, path-level ones included', () => {
      expect(analyzeParameters([p('limit', 'query')], [qs('q')]).querystring).toMatchObject({
        code: 'QUERYSTRING_WITH_QUERY_PARAMETERS',
        slot: { level: 'operation', index: 0 },
        querystrings: 1,
      });
    });

    it('reports a querystring parameter without a media type', () => {
      for (const extra of [{}, { content: {} }, { content: 'x' }, { schema: { type: 'string' } }]) {
        expect(analyzeParameters([], [qs('q', extra)]).querystring).toMatchObject({
          code: 'QUERYSTRING_PARAMETER_WITHOUT_CONTENT',
          slot: { index: 0 },
        });
      }
    });
  });
});

describe('ParameterResolver: parameters defined with content', () => {
  const filterSchema = { type: 'object', properties: { status: { type: 'string' } } };

  it('takes the input schema from the media type and maps the value without style', () => {
    const { inputSchema, mapper } = resolve({
      parameters: [
        {
          name: 'filter',
          in: 'query',
          description: 'A filter',
          deprecated: true,
          content: { 'application/json': { schema: filterSchema } },
        },
      ],
    });
    expect(inputSchema).toEqual({
      type: 'object',
      properties: {
        filter: {
          ...filterSchema,
          description: 'A filter',
          deprecated: true,
          'x-parameter-location': 'query',
          'x-parameter-content-type': 'application/json',
        },
      },
      additionalProperties: false,
    });
    expect(mapper).toEqual([
      {
        inputKey: 'filter',
        type: 'query',
        key: 'filter',
        required: false,
        serialization: { contentType: 'application/json' },
      },
    ]);
    // the keys are absent, not undefined
    expect(Object.keys(mapper[0])).toEqual(['inputKey', 'type', 'key', 'required', 'serialization']);
  });

  it('works in every location, header names and path requiredness included', () => {
    const json = { 'application/json': { schema: { type: 'array', items: { type: 'integer' } } } };
    const { inputSchema, mapper } = resolve({
      parameters: [
        { name: 'ids', in: 'path', content: json },
        { name: 'X-Filter', in: 'header', required: true, content: json },
        { name: 'prefs', in: 'cookie', content: json },
      ],
    });
    expect(inputSchema.required).toEqual(['ids', 'X-Filter']);
    expect((inputSchema.properties as any)['X-Filter']).toEqual({
      type: 'array',
      items: { type: 'integer' },
      'x-parameter-location': 'header',
      'x-parameter-content-type': 'application/json',
    });
    expect(mapper.map((m) => [m.type, m.required, m.serialization?.contentType])).toEqual([
      ['path', true, 'application/json'],
      ['header', true, 'application/json'],
      ['cookie', false, 'application/json'],
    ]);
  });

  it('reads a value without a media schema as unconstrained for JSON, an object for a form, a string otherwise', () => {
    const shapes = [{}, 'junk', null, { itemSchema: { type: 'string' } }, { schema: null }, { $ref: '#/m' }];
    for (const [mediaType, expected] of [
      ['text/plain', { type: 'string' }],
      ['application/x-www-form-urlencoded', { type: 'object' }],
      ['application/json', {}],
      ['application/problem+json; charset=utf-8', {}],
      ['Application/JSON', {}],
    ] as const) {
      const { inputSchema } = resolve({
        parameters: shapes.map((media, i) => ({ name: `p${i}`, in: 'query', content: { [mediaType]: media } })),
      });
      for (let i = 0; i < shapes.length; i++) {
        expect((inputSchema.properties as any)[`p${i}`]).toEqual({
          ...expected,
          'x-parameter-location': 'query',
          'x-parameter-content-type': mediaType,
        });
      }
    }
  });

  describe('one media-type classification for a content parameter without a schema', () => {
    it.each(SCHEMA_WITHOUT_MEDIA_SCHEMA)('gives %j the input schema %j', (mediaType, expected) => {
      const { inputSchema, mapper } = resolve({
        parameters: [
          { name: 'q', in: 'query', content: { [mediaType]: {} } },
          { name: 'x-h', in: 'header', content: { [mediaType]: {} } },
          { name: 'c', in: 'cookie', content: { [mediaType]: {} } },
          { name: 'id', in: 'path', required: true, content: { [mediaType]: {} } },
        ],
      });

      for (const [name, location] of [
        ['q', 'query'],
        ['x-h', 'header'],
        ['c', 'cookie'],
        ['id', 'path'],
      ]) {
        expect((inputSchema.properties as any)[name]).toEqual({
          ...expected,
          'x-parameter-location': location,
          'x-parameter-content-type': mediaType,
          // Only an input of a type that fits a header has one
          ...(location === 'header' && 'type' in expected && expected.type === 'string' && { 'x-mcp-header': 'x-h' }),
        });
      }
      expect(mapper.map((entry) => entry.serialization?.contentType)).toEqual([mediaType, mediaType, mediaType, mediaType]);
    });

    it.each(SCHEMA_WITHOUT_MEDIA_SCHEMA)('gives a whole query of %j the input schema %j', (mediaType, expected) => {
      const { inputSchema, mapper } = resolve({
        parameters: [{ name: 'search', in: 'querystring', content: { [mediaType]: {} } }],
      });

      expect((inputSchema.properties as any).search).toEqual({
        ...expected,
        'x-parameter-location': 'query',
        'x-parameter-whole-query': true,
        'x-parameter-content-type': mediaType,
      });
      expect(mapper[0]).toMatchObject({ wholeQuery: true, serialization: { contentType: mediaType } });
    });

    it('gives each parameter its own schema object, never one shared between parameters', () => {
      const { inputSchema } = resolve({
        parameters: [
          { name: 'a', in: 'query', content: { 'application/x-www-form-urlencoded': {} } },
          { name: 'b', in: 'query', content: { 'application/x-www-form-urlencoded': {} } },
        ],
      });
      const properties = inputSchema.properties as any;

      expect(properties.a).not.toBe(properties.b);
      properties.a.properties = { changed: true };
      expect(properties.b.properties).toBeUndefined();
    });

    it('keeps the schema of the media type when it has one, whatever its class', () => {
      for (const mediaType of ['application/json', 'application/x-www-form-urlencoded', 'text/json', 'text/plain']) {
        const { inputSchema } = resolve({
          parameters: [{ name: 'q', in: 'query', content: { [mediaType]: { schema: { type: 'integer' } } } }],
        });

        expect((inputSchema.properties as any).q.type).toBe('integer');
      }
    });
  });

  it('accepts a boolean schema in the media type', () => {
    const { inputSchema } = resolve({ parameters: [{ name: 'a', in: 'query', content: { 'application/json': { schema: true } } }] });
    expect((inputSchema.properties as any).a).toEqual({ 'x-parameter-location': 'query', 'x-parameter-content-type': 'application/json' });
    // `false` accepts no value
    const never = resolve({ parameters: [{ name: 'a', in: 'query', content: { 'application/json': { schema: false } } }] });
    expect((never.inputSchema.properties as any).a).toEqual({
      not: {},
      'x-parameter-location': 'query',
      'x-parameter-content-type': 'application/json',
    });
  });

  it('carries the media type encoding when it is a non-empty map', () => {
    const encoding = { tags: { style: 'form', explode: true } };
    const form = (value: unknown) => ({
      'application/x-www-form-urlencoded': { schema: { type: 'object' }, encoding: value },
    });
    const { mapper } = resolve({
      parameters: [
        { name: 'a', in: 'query', content: form(encoding) },
        { name: 'b', in: 'query', content: form({}) },
        { name: 'c', in: 'query', content: form('x') },
        { name: 'd', in: 'query', content: form(['x']) },
      ],
    });
    expect(mapper.map((m) => m.serialization)).toEqual([
      { contentType: 'application/x-www-form-urlencoded', encoding },
      { contentType: 'application/x-www-form-urlencoded' },
      { contentType: 'application/x-www-form-urlencoded' },
      { contentType: 'application/x-www-form-urlencoded' },
    ]);
  });

  it('reads one of several media types by preference', () => {
    const { mapper, inputSchema } = resolve({
      parameters: [
        { name: 'a', in: 'query', content: { 'text/plain': { schema: { type: 'string' } }, 'application/json': { schema: { type: 'object' } } } },
      ],
    });
    expect(mapper[0].serialization).toEqual({ contentType: 'application/json' });
    expect((inputSchema.properties as any).a.type).toBe('object');
  });

  it('keeps reading schema, with its style, when a parameter has both', () => {
    const { inputSchema, mapper } = resolve({
      parameters: [
        {
          name: 'a',
          in: 'query',
          style: 'form',
          explode: false,
          schema: { type: 'array', items: { type: 'string' } },
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      ],
    });
    expect((inputSchema.properties as any).a).toEqual({
      type: 'array',
      items: { type: 'string' },
      'x-parameter-location': 'query',
      'x-parameter-style': 'form',
      'x-parameter-explode': false,
    });
    expect(mapper[0]).toEqual({
      inputKey: 'a',
      type: 'query',
      key: 'a',
      required: false,
      style: 'form',
      explode: false,
      allowReserved: undefined,
      serialization: undefined,
    });
  });

  it('reads a style, explode or allowReserved that is a map or a list as absent', () => {
    const large = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`k${index}`, index]));
    for (const value of [large, [large], []]) {
      const { inputSchema, mapper } = resolve({
        parameters: [
          { name: 'a', in: 'query', schema: { type: 'string' }, style: value, explode: value, allowReserved: value },
        ],
      });
      expect((inputSchema.properties as any).a).toEqual({ type: 'string', 'x-parameter-location': 'query' });
      expect(mapper[0]).toEqual({ inputKey: 'a', type: 'query', key: 'a', required: false });
    }
    // Others are passed on as they are
    const { inputSchema, mapper } = resolve({
      parameters: [{ name: 'a', in: 'query', schema: { type: 'string' }, style: 5, explode: 'false', allowReserved: 1 }],
    });
    expect((inputSchema.properties as any).a).toMatchObject({ 'x-parameter-style': 5, 'x-parameter-explode': 'false' });
    expect(mapper[0]).toMatchObject({ style: 5, explode: 'false', allowReserved: 1 });
  });

  it('reads a parameter whose content is unusable as before: a string, styled', () => {
    for (const content of [{}, 'application/json', ['application/json']]) {
      const { inputSchema, mapper } = resolve({ parameters: [{ name: 'a', in: 'query', style: 'form', content }] });
      expect((inputSchema.properties as any).a).toEqual({
        type: 'string',
        'x-parameter-location': 'query',
        'x-parameter-style': 'form',
      });
      expect(mapper[0]).toMatchObject({ style: 'form', serialization: undefined });
    }
  });

  it('takes examples from the parameter first, else from the media type', () => {
    const content = (media: Record<string, unknown>) => ({ 'application/json': { schema: { type: 'object' }, ...media } });
    const { inputSchema } = resolve(
      {
        parameters: [
          { name: 'own', in: 'query', example: { a: 1 }, content: content({ example: { b: 2 } }) },
          { name: 'media', in: 'query', content: content({ examples: { x: { dataValue: { c: 3 }, value: { d: 4 } } } }) },
          { name: 'single', in: 'query', content: content({ example: { e: 5 } }) },
          { name: 'none', in: 'query', content: content({}) },
        ],
      },
      undefined,
      { includeExamples: true },
    );
    const examples = (key: string) => (inputSchema.properties as any)[key].examples;
    expect([examples('own'), examples('media'), examples('single'), examples('none')]).toEqual([
      [{ a: 1 }],
      [{ c: 3 }],
      [{ e: 5 }],
      undefined,
    ]);
    // off by default
    const plain = resolve({ parameters: [{ name: 'a', in: 'query', example: 1, content: content({ example: 2 }) }] });
    expect((plain.inputSchema.properties as any).a.examples).toBeUndefined();
  });
});

describe('ParameterResolver: in: querystring', () => {
  const form = {
    'application/x-www-form-urlencoded': {
      schema: { type: 'object', properties: { q: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } } },
      encoding: { tags: { explode: true } },
    },
  };

  it('maps the whole query string as one query entry typed by its content', () => {
    const { inputSchema, mapper } = resolve({
      parameters: [
        { name: 'search', in: 'querystring', required: true, description: 'The search', content: form },
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      ],
    });
    expect(mapper).toEqual([
      {
        inputKey: 'search',
        type: 'query',
        key: 'search',
        required: true,
        serialization: { contentType: 'application/x-www-form-urlencoded', encoding: { tags: { explode: true } } },
        wholeQuery: true,
      },
      expect.objectContaining({ inputKey: 'id', type: 'path' }),
    ]);
    expect(inputSchema.required).toEqual(['search', 'id']);
    expect((inputSchema.properties as any).search).toEqual({
      type: 'object',
      properties: { q: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
      description: 'The search',
      'x-parameter-location': 'query',
      'x-parameter-content-type': 'application/x-www-form-urlencoded',
      'x-parameter-whole-query': true,
    });
  });

  it('reads content even when the parameter also has schema and style, which do not apply', () => {
    const { mapper } = resolve({
      parameters: [{ name: 'q', in: 'querystring', schema: { type: 'string' }, style: 'form', content: { 'text/plain': {} } }],
    });
    expect(mapper).toEqual([
      { inputKey: 'q', type: 'query', key: 'q', required: false, serialization: { contentType: 'text/plain' }, wholeQuery: true },
    ]);
  });

  it('renames on a conflict with a body property like any query parameter', () => {
    const { mapper } = resolve({
      parameters: [{ name: 'filter', in: 'querystring', content: { 'application/json': { schema: { type: 'object' } } } }],
      requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { filter: { type: 'string' } } } } } },
    });
    expect(mapper.map((m) => [m.inputKey, m.type, m.wholeQuery])).toEqual([
      ['queryFilter', 'query', true],
      ['bodyFilter', 'body', undefined],
    ]);
  });

  it('throws a GenerationError for parameters that break a querystring rule', () => {
    const qs = { name: 'q', in: 'querystring', content: { 'application/json': {} } };
    const cases: Array<[unknown[], unknown[], string]> = [
      [[qs], [{ ...qs, name: 'r' }], 'MULTIPLE_QUERYSTRING_PARAMETERS'],
      [[{ name: 'limit', in: 'query', schema: {} }], [qs], 'QUERYSTRING_WITH_QUERY_PARAMETERS'],
      [[], [{ name: 'q', in: 'querystring', schema: {} }], 'QUERYSTRING_PARAMETER_WITHOUT_CONTENT'],
    ];
    for (const [pathLevel, operationLevel, code] of cases) {
      let error: unknown;
      try {
        resolve({ parameters: operationLevel }, pathLevel);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(GenerationError);
      expect((error as GenerationError).message).toContain(code);
      expect((error as GenerationError).context).toEqual({ code });
    }
  });
});

describe('ParameterResolver: path-level and operation-level parameters', () => {
  it('lets the operation parameter override the path-level one: one input key, sent once', () => {
    const { inputSchema, mapper } = resolve(
      {
        parameters: [
          { name: 'limit', in: 'query', required: true, schema: { type: 'integer', maximum: 50 } },
          { name: 'q', in: 'query', schema: { type: 'string' } },
        ],
      },
      [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 100 } },
      ],
    );
    expect(Object.keys(inputSchema.properties!)).toEqual(['id', 'limit', 'q']);
    expect((inputSchema.properties as any).limit.maximum).toBe(50);
    expect(inputSchema.required).toEqual(['id', 'limit']);
    expect(mapper.map((m) => [m.inputKey, m.type, m.key])).toEqual([
      ['id', 'path', 'id'],
      ['limit', 'query', 'limit'],
      ['q', 'query', 'q'],
    ]);
  });

  it('keeps every parameter of one name in different locations, renamed as before', () => {
    const { mapper } = resolve(
      { parameters: [{ name: 'id', in: 'query', schema: { type: 'string' } }] },
      [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    );
    expect(mapper.map((m) => [m.inputKey, m.type])).toEqual([
      ['pathId', 'path'],
      ['queryId', 'query'],
    ]);
  });

  it('uses the last of several parameters with one name and location in a list', () => {
    const { inputSchema, mapper } = resolve({
      parameters: [
        { name: 'page', in: 'query', schema: { type: 'string' } },
        { name: 'page', in: 'query', schema: { type: 'integer' } },
      ],
    });
    expect(mapper).toHaveLength(1);
    expect((inputSchema.properties as any).page.type).toBe('integer');
  });

  it('passes the conflict index of the merged list to a custom conflict resolver', () => {
    const calls: unknown[] = [];
    new ParameterResolver({
      conflictResolver: (name, location, index) => {
        calls.push([name, location, index]);
        return `${location}_${name}`;
      },
    }).resolve(
      {
        parameters: [
          { name: 'x', in: 'query', schema: {} },
          { name: 'x', in: 'header', schema: {} },
        ],
      },
      [{ name: 'x', in: 'query', schema: {} } as any],
    );
    expect(calls).toEqual([
      ['x', 'query', 0],
      ['x', 'header', 1],
    ]);
  });
});

describe('collectExampleValues: Example Object data', () => {
  it('prefers dataValue, falls back to value, and never reads serialized forms', () => {
    expect(
      collectExampleValues(undefined, {
        both: { dataValue: { a: 1 }, value: 'ignored' },
        data: { dataValue: 0 },
        nullData: { dataValue: null, value: 'x' },
        value: { value: 'v' },
        serialized: { serializedValue: 'a=1' },
        external: { externalValue: 'https://example.com/x.json' },
        ref: { $ref: '#/components/examples/x' },
      }),
    ).toEqual([{ a: 1 }, 0, null, 'v']);
  });

  it('falls back to example when no Example Object holds data', () => {
    expect(collectExampleValues('single', { serialized: { serializedValue: 'x' } })).toEqual(['single']);
    expect(collectExampleValues(undefined, { serialized: { serializedValue: 'x' } })).toBeUndefined();
  });

  it('reads dataValue as an own property only', () => {
    const entry = Object.create({ dataValue: 'inherited' });
    entry.value = 'own';
    expect(collectExampleValues(undefined, { entry })).toEqual(['own']);
  });
});

describe('ParameterResolver: boolean schemas', () => {
  it('reads a parameter schema false as an input that accepts no value', () => {
    const { inputSchema, mapper } = resolve({
      parameters: [
        { name: 'id', in: 'path', required: true, schema: false, description: 'gone' },
        { name: 'q', in: 'query', schema: true },
      ],
    });
    expect(inputSchema.properties).toEqual({
      id: { not: {}, description: 'gone', 'x-parameter-location': 'path' },
      q: { 'x-parameter-location': 'query' },
    });
    expect(inputSchema.required).toEqual(['id']);
    expect(mapper.map((m) => m.inputKey)).toEqual(['id', 'q']);
  });

  it('keeps a false body property as an input no value satisfies, required when the body requires it', () => {
    const body = (required: boolean) =>
      resolve({
        requestBody: {
          required,
          content: {
            'application/json': {
              schema: { type: 'object', properties: { gone: false, any: true, name: { type: 'string' } }, required: ['gone'] },
            },
          },
        },
      });
    const { inputSchema, mapper } = body(true);
    expect(inputSchema.properties).toEqual({
      gone: { not: {}, 'x-parameter-location': 'body' },
      any: { 'x-parameter-location': 'body' },
      name: { type: 'string', 'x-parameter-location': 'body' },
    });
    expect(inputSchema.required).toEqual(['gone']);
    expect(mapper.map((m) => [m.inputKey, m.required, m.wholeBody])).toEqual([
      ['gone', true, undefined],
      ['any', false, undefined],
      ['name', false, undefined],
    ]);
    expect(body(false).inputSchema.required).toBeUndefined();
  });

  it('reads a false form body, and a body with a false allOf member, as a whole body that accepts nothing', () => {
    const form = resolve({ requestBody: { content: { 'application/x-www-form-urlencoded': { schema: false } } } });
    expect(form.inputSchema.properties).toEqual({ body: { not: {}, 'x-parameter-location': 'body' } });
    expect(form.mapper[0].serialization).toEqual({ contentType: 'application/x-www-form-urlencoded' });

    const allOf = resolve({
      requestBody: {
        content: { 'application/json': { schema: { allOf: [false, { type: 'object', properties: { a: false } }] } } },
      },
    });
    // A false member accepts no value, which named properties cannot say
    expect(allOf.mapper).toEqual([expect.objectContaining({ key: 'body', wholeBody: true })]);
    expect(allOf.inputSchema.properties?.['body']).toMatchObject({ allOf: [{ not: {} }, expect.anything()] });
  });

  it('takes any body for a media type without a schema, and none for one whose schema is not a schema', () => {
    for (const schema of [undefined, null, 0, '']) {
      const { inputSchema, mapper } = resolve({ requestBody: { content: { 'application/json': { schema } } } });
      expect(inputSchema.properties).toEqual({ body: { 'x-parameter-location': 'body' } });
      expect(mapper).toEqual([expect.objectContaining({ inputKey: 'body', type: 'body', wholeBody: true })]);
    }
    // A truthy value that is not a schema is passed over, as before
    expect(resolve({ requestBody: { content: { 'application/json': { schema: 'x' } } } }).mapper).toEqual([]);
  });
});

// OpenAPI 3.1.1 4.8.14.3 and 3.2.0 4.14.7, "Considerations for File Uploads": "a PNG image as a binary file" is
// `image/png: {}`, "arbitrary JSON without constraints beyond being syntactically valid" is `application/json: {}`; in
// 3.0.4 (4.7.14.1) `schema` is not required.
describe('ParameterResolver: a parameter with an empty schema (issue #123)', () => {
  it('accepts any value for `schema: null`, and is still text without a schema or with an unusable `content`', () => {
    const { inputSchema } = resolve({
      parameters: [
        { name: 'empty', in: 'query', schema: null },
        { name: 'absent', in: 'query' },
        { name: 'number', in: 'query', schema: 7 },
        { name: 'beside', in: 'query', schema: null, content: {} },
      ],
    });
    expect(inputSchema.properties).toEqual({
      empty: { 'x-parameter-location': 'query' },
      absent: { type: 'string', 'x-parameter-location': 'query' },
      number: { type: 'string', 'x-parameter-location': 'query' },
      beside: { type: 'string', 'x-parameter-location': 'query' },
    });
  });
});

describe('ParameterResolver: a request body without a schema', () => {
  const bodyOf = (content: unknown, extra: Record<string, unknown> = {}, options = {}) =>
    resolve({ requestBody: { content, ...extra } }, undefined, options);
  const inputOf = (content: unknown) => bodyOf(content).inputSchema.properties;

  it.each([
    ['application/json', {}],
    ['application/vnd.api+json; ext=x', {}],
    ['application/x-www-form-urlencoded', { type: 'object' }],
    ['multipart/form-data', { type: 'object' }],
    ['text/plain', { type: 'string' }],
    ['application/xml', { type: 'string' }],
    ['application/octet-stream', { type: 'string', format: 'binary' }],
    ['image/png', { type: 'string', format: 'binary' }],
  ])('is one input for %s', (contentType, schema: Record<string, unknown>) => {
    const { inputSchema, mapper } = bodyOf({ [contentType]: {} });

    expect(inputSchema).toEqual({
      type: 'object',
      properties: { body: { ...schema, 'x-parameter-location': 'body' } },
      additionalProperties: false,
    });
    expect(mapper).toEqual([
      {
        inputKey: 'body',
        type: 'body',
        key: 'body',
        required: false,
        wholeBody: true,
        serialization: { contentType, ...(schema['format'] === 'binary' && { binary: true }) },
      },
    ]);
  });

  it('is required when the request body is', () => {
    const { inputSchema, mapper } = bodyOf({ 'image/png': {} }, { required: true });

    expect(inputSchema.required).toEqual(['body']);
    expect(mapper[0].required).toBe(true);
  });

  it('keeps the Encoding Objects and, when asked for, the examples of the media type', () => {
    const encoding = { tags: { explode: false } };
    expect(bodyOf({ 'application/x-www-form-urlencoded': { encoding } }).mapper[0].serialization).toEqual({
      contentType: 'application/x-www-form-urlencoded',
      encoding,
    });

    const media = { example: { a: 1 } };
    expect(inputOf({ 'application/json': media })).toEqual({ body: { 'x-parameter-location': 'body' } });
    expect(bodyOf({ 'application/json': media }, {}, { includeExamples: true }).inputSchema.properties).toEqual({
      body: { examples: [{ a: 1 }], 'x-parameter-location': 'body' },
    });
  });

  it('reads the media type that has a schema when there is one, whose properties are the inputs as ever', () => {
    const schema = { type: 'object', properties: { name: { type: 'string' } } };
    const { inputSchema, mapper } = bodyOf({ 'application/json': {}, 'application/xml': { schema } });

    expect(Object.keys(inputSchema.properties!)).toEqual(['name']);
    expect(mapper.map((entry) => entry.serialization)).toEqual([{ contentType: 'application/xml' }]);
  });

  it('is renamed, like any body, when a parameter is called body too', () => {
    const { mapper } = resolve({
      parameters: [{ name: 'body', in: 'query', schema: { type: 'string' } }],
      requestBody: { content: { 'text/plain': {} } },
    });

    expect(mapper.map(({ inputKey, type, key }) => [inputKey, type, key])).toEqual([
      ['queryBody', 'query', 'body'],
      ['bodyBody', 'body', 'body'],
    ]);
  });

  it.each([
    ['only itemSchema', { 'application/jsonl': { itemSchema: { type: 'object' } } }],
    ['an unresolved reference', { 'application/json': { $ref: '#/components/mediaTypes/Pet' } }],
    ['a key that names no media type', { schema: { type: 'object' } }],
    ['no media type', {}],
    ['a content that is no map', 'text/plain'],
  ])('takes no body input for %s, as before', (_label, content) => {
    expect(bodyOf(content, { required: true })).toMatchObject({ inputSchema: { properties: {} }, mapper: [] });
  });

  it('reads a media type without a value (YAML `application/json:`) and an itemSchema of null as no schema', () => {
    expect(inputOf({ 'application/json': null })).toEqual({ body: { 'x-parameter-location': 'body' } });
    expect(inputOf({ 'text/plain': { itemSchema: null } })).toEqual({ body: { type: 'string', 'x-parameter-location': 'body' } });
  });
});

/** A keyword with a wrong value is left out of the schema, but a request is made as the document's keywords say */
describe('ParameterResolver: a body whose schema holds a mistake (issue #115)', () => {
  const name = { type: 'string' };
  const inputs = (schema: object, contentType = 'application/json') =>
    resolve({ requestBody: { required: true, content: { [contentType]: { schema } } } });

  it.each([
    { patternProperties: { '(?i)^x-': name }, additionalProperties: false },
    { patternProperties: 5, additionalProperties: false },
    { patternProperties: { '(?i)^x-': name } },
    { oneOf: { type: 'object' } },
    { anyOf: [] },
    { if: 5, then: { required: ['tag'] } },
    { minProperties: '1' },
    { dependentRequired: { name: 'tag' } },
    { propertyNames: 'x' },
    { unevaluatedProperties: 'false' },
    // Here the mistake is below the keyword that goes
    { not: { type: 'int' } },
    { not: { properties: { tag: { anyOf: [null] } } } },
    { allOf: [{ type: 'object', not: { required: true } }] },
  ])('is still one input with %j', async (keywords) => {
    for (const contentType of ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      const { mapper } = inputs({ type: 'object', properties: { name }, ...keywords }, contentType);
      expect(mapper).toMatchObject([{ inputKey: 'body', wholeBody: true }]);
    }
  });

  it('is sent with the properties the document does not name', async () => {
    const schema = {
      type: 'object',
      properties: { name },
      patternProperties: { '(?i)^x-': name },
      additionalProperties: false,
    };
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/pets': {
          post: {
            operationId: 'add',
            requestBody: { required: true, content: { 'application/json': { schema } } },
            responses: { 204: { description: 'Done' } },
          },
        },
      },
    });
    const [tool] = await generator.generateTools();
    const body = { name: 'Rex', 'x-tag': 'good' };

    expect(new Ajv2020({ strict: false }).validate(tool.inputSchema, { body })).toBe(true);
    expect((await buildHttpRequest(tool, { body })).body).toBe(JSON.stringify(body));
  });

  it.each([
    { type: 'int' },
    { required: true },
    { properties: { name: { type: 'String' } } },
    { additionalProperties: false, minLength: '1' },
    { allOf: [{ properties: { tag: { type: 'int' } } }] },
    // A nullable body without a `type` is one input: this one has a `type`, though a wrong one
    { type: 'Object', nullable: true },
    { type: '', nullable: true },
    { type: null, 'x-nullable': true },
    { type: undefined, nullable: 1, 'x-nullable': true },
  ])('is split into inputs as before with %j', (keywords) => {
    const { mapper } = inputs({ type: 'object', properties: { name }, ...keywords });
    expect(mapper.map(({ inputKey, wholeBody }) => [inputKey, wholeBody])).toContainEqual(['name', undefined]);
  });

  // A cycle takes these keywords away, with a mistake beside them or without
  it.each([
    [{ pattern: 'a\\-b' }, 'not'],
    [{ title: 5 }, 'not'],
    [{ unevaluatedProperties: 'false' }, 'allOf'],
  ])('is split into inputs with %j, where a cycle below its `%s` decides', (keywords, keyword) => {
    const node: Record<string, unknown> = { type: 'object', properties: {} };
    (node['properties'] as Record<string, unknown>)['next'] = node;
    const { mapper } = inputs({ properties: { name }, ...keywords, [keyword]: keyword === 'allOf' ? [node] : node });
    expect(mapper[0].wholeBody).toBeUndefined();
    expect(mapper.map(({ inputKey }) => inputKey)).toContain('name');
  });

  it('does not make a file of a part', () => {
    const properties = {
      profile: { type: 'Object', contentMediaType: 'application/json' },
      photo: { contentMediaType: 'image/png', contentEncoding: 5 },
      file: { contentMediaType: 'image/png', title: 5 },
      raw: { type: 'file', required: true },
      either: { type: ['file', 'nul'] },
    };
    const { mapper } = inputs({ type: 'object', properties }, 'multipart/form-data');
    expect(mapper.map(({ inputKey, serialization }) => [inputKey, serialization?.binary])).toEqual([
      ['profile', undefined],
      ['photo', undefined],
      ['file', true],
      ['raw', true],
      ['either', true],
    ]);
  });

  it('reads a property that two members define as the document wrote both', () => {
    const upload = { type: 'string', format: 'binary' };
    const parts = (first: object, second: object) =>
      inputs({ allOf: [{ properties: { part: first } }, { properties: { part: second } }] }, 'multipart/form-data');

    // With one `type` each says another thing, so the part is no file
    expect(parts(upload, { type: 'String' }).mapper[0].serialization?.binary).toBeUndefined();
    expect(parts({ contentMediaType: 'image/png' }, { type: 'String' }).mapper[0].serialization?.binary).toBeUndefined();
    expect(parts(upload, { title: 5 }).mapper[0].serialization?.binary).toBe(true);
    // The last `readOnly` counts, and only `true` keeps the property out of a request
    expect(parts({ readOnly: true }, { readOnly: 1 }).mapper[0].inputKey).toBe('part');
    expect(parts({ readOnly: 1 }, { readOnly: true }).mapper[0].inputKey).toBe('body');
  });
});

describe('ParameterResolver: the description of a request body', () => {
  const description = 'Ids of the pets to delete, at most 100';
  const bodyOf = (
    media: Record<string, unknown>,
    extra: Record<string, unknown> = {},
    contentType = 'application/json',
  ) => resolve({ requestBody: { description, content: { [contentType]: media }, ...extra } }).inputSchema.properties;

  it.each([
    ['an array', { schema: { type: 'array', items: { type: 'string' } } }, 'application/json'],
    ['a string', { schema: { type: 'string' } }, 'text/plain'],
    ['a union', { schema: { anyOf: [{ type: 'string' }, { type: 'integer' }] } }, 'application/json'],
    ['a map', { schema: { type: 'object', additionalProperties: { type: 'string' } } }, 'application/json'],
    ['a file', { schema: { type: 'string', format: 'binary' } }, 'application/octet-stream'],
    ['a body without a schema', {}, 'application/json'],
  ])('is on the body input of %s', (_label, media, contentType) => {
    expect(bodyOf(media, {}, contentType)).toMatchObject({ body: { description, 'x-parameter-location': 'body' } });
  });

  it('replaces the description of the schema, as the one of a parameter does', () => {
    const schema = { type: 'array', items: { type: 'string' }, description: 'A list of ids' };
    const { inputSchema } = resolve({
      parameters: [{ name: 'ids', in: 'query', description, schema }],
      requestBody: { description, content: { 'application/json': { schema } } },
    });

    expect(inputSchema.properties).toMatchObject({ ids: { description }, body: { description } });
    // The schema is the document's: it keeps its own
    expect(schema.description).toBe('A list of ids');
  });

  it.each([[undefined], [''], [7], [{ text: 'x' }]])(
    'leaves the one of the schema when the body has no text (%p)',
    (none) => {
      const schema = { type: 'array', items: { type: 'string' }, description: 'A list of ids' };
      expect(bodyOf({ schema }, { description: none })).toMatchObject({ body: { description: 'A list of ids' } });
    },
  );

  it('is on no input when the properties of the body are the inputs', () => {
    const schema = {
      type: 'object',
      properties: { ids: { type: 'array', description: 'The ids' }, force: { type: 'boolean' } },
    };
    expect(bodyOf({ schema })).toEqual({
      ids: { type: 'array', description: 'The ids', 'x-parameter-location': 'body' },
      force: { type: 'boolean', 'x-parameter-location': 'body' },
    });
  });
});

describe('ParameterResolver: examples of a body whose properties are the inputs', () => {
  const properties = { name: { type: 'string' }, age: { type: 'integer' } };
  const example = { name: 'Rex', age: 3 };
  /** The `examples` of each input of a JSON body with this Media Type Object */
  const examplesOf = (media: Record<string, unknown>, options = {}) => {
    const { inputSchema } = resolve({ requestBody: { content: { 'application/json': media } } }, undefined, options);
    return Object.fromEntries(
      Object.entries(inputSchema.properties ?? {}).map(([name, input]) => [
        name,
        (input as { examples?: unknown }).examples,
      ]),
    );
  };

  it.each([
    ['an example of the schema', { type: 'object', properties, example }],
    ['the examples of a 3.1 schema', { type: 'object', properties, examples: [example] }],
    ['an example of an allOf member', { allOf: [{ type: 'object', properties, example }] }],
    [
      'the examples of a nested allOf member',
      { allOf: [{ type: 'object', properties }, { allOf: [{ examples: [example] }] }] },
    ],
  ])('splits %s, with and without includeExamples', (_label, schema) => {
    expect(examplesOf({ schema })).toEqual({ name: ['Rex'], age: [3] });
    expect(examplesOf({ schema }, { includeExamples: true })).toEqual({ name: ['Rex'], age: [3] });
  });

  it('splits every value of a list, over the properties each has', () => {
    const examples = [example, { name: 'Tom' }, { age: null }, 'no object', ['Rex'], null, { name: undefined }];
    expect(examplesOf({ schema: { type: 'object', properties, examples } })).toEqual({
      name: ['Rex', 'Tom'],
      age: [3, null],
    });
  });

  it('keeps the examples a property has of its own, whatever the body says', () => {
    const own = { name: { type: 'string', example: 'Ada' }, age: { type: 'integer', examples: [] } };
    expect(examplesOf({ schema: { type: 'object', properties: own, example } })).toEqual({ name: ['Ada'], age: [3] });
  });

  it('takes the closest example of a property: the schema, then the last allOf member', () => {
    const schema = {
      properties: { ...properties, tag: { type: 'string' } },
      allOf: [{ example: { name: 'first', age: 1, tag: 'first' } }, { example: { name: 'last', age: 2 } }],
      example: { name: 'schema' },
    };
    expect(examplesOf({ schema })).toEqual({ name: ['schema'], age: [2], tag: ['first'] });
  });

  it('puts the example of the media type first when it is asked for, property by property', () => {
    const own = { ...properties, tag: { type: 'string', example: 'own' }, kind: { type: 'string', example: 'own' } };
    const media = {
      schema: { type: 'object', properties: own, example: { name: 'schema', age: 1, kind: 'schema' } },
      example: { name: 'media', tag: 'media' },
    };
    expect(examplesOf(media)).toEqual({ name: ['schema'], age: [1], tag: ['own'], kind: ['own'] });
    expect(examplesOf(media, { includeExamples: true })).toEqual({
      name: ['media'],
      age: [1],
      tag: ['media'],
      kind: ['own'],
    });
  });

  it('reads own members of an example only, and a property called __proto__', () => {
    const schema = JSON.parse(
      '{"type":"object","properties":{"toString":{"type":"string"},"__proto__":{"type":"string"}},"example":{"__proto__":"p"}}',
    );
    const { inputSchema } = resolve({ requestBody: { content: { 'application/json': { schema } } } });
    const input = (name: string) => Object.getOwnPropertyDescriptor(inputSchema.properties, name)?.value;
    expect(input('toString')).toEqual({ type: 'string', 'x-parameter-location': 'body' });
    expect(input('__proto__')).toEqual({ type: 'string', examples: ['p'], 'x-parameter-location': 'body' });
  });

  it('changes nothing for a body without an example, or one that is one input', () => {
    expect(examplesOf({ schema: { type: 'object', properties } })).toEqual({ name: undefined, age: undefined });
    const whole = { type: 'object', additionalProperties: { type: 'string' }, example };
    expect(examplesOf({ schema: whole })).toEqual({ body: [example] });
    expect(examplesOf({ schema: whole, example: { a: 'b' } }, { includeExamples: true })).toEqual({
      body: [{ a: 'b' }],
    });
    // `examples` is a list in JSON Schema: another value is left out, as any keyword with a mistake
    expect(examplesOf({ schema: { type: 'array', items: {}, examples: 'no list' } })).toEqual({ body: undefined });
  });

  it('splits no example of a schema with more than 1,000 values, which would use up the nodes of the tool', () => {
    const list = { type: 'object', properties: { ids: {} } };
    const ids = (count: number) => Array.from({ length: count }, (_, index) => index);
    // The list of examples, the example and its list are values too
    expect(examplesOf({ schema: { ...list, example: { ids: ids(997) } } })).toEqual({ ids: [ids(997)] });
    const loop: Record<string, unknown> = {};
    loop['ids'] = [loop];
    for (const example of [{ ids: ids(998) }, { ids: ids(30_000) }, { ids: ids(500).map(() => [1]) }, loop]) {
      expect(examplesOf({ schema: { ...list, example } })).toEqual({ ids: undefined });
    }
    // Asked for, that of the media type is shown whatever its size
    const example = { ids: ids(1500) };
    expect(examplesOf({ schema: list, example }, { includeExamples: true })).toEqual({ ids: [ids(1500)] });
  });

  // OpenAPI: a readOnly property "SHOULD NOT be sent as part of the request"
  describe('shows no readOnly property', () => {
    const owner = { type: 'object', properties: { id: { type: 'integer', readOnly: true }, name: { type: 'string' } } };
    const schema = { type: 'object', properties: { id: { type: 'integer', readOnly: true }, name: {}, owner } };
    const full = { id: 1, name: 'Rex', owner: { id: 7, name: 'Ada' } };
    const sendable = { name: 'Rex', owner: { name: 'Ada' } };

    it('of the schema, of an allOf member or of the media type', () => {
      const split = { name: ['Rex'], owner: [{ name: 'Ada' }] };
      expect(examplesOf({ schema: { ...schema, example: full } })).toEqual(split);
      expect(examplesOf({ schema: { allOf: [schema, { example: full }] } })).toEqual(split);
      expect(examplesOf({ schema, example: full }, { includeExamples: true })).toEqual(split);
      // The document keeps its example
      expect(full.owner).toEqual({ id: 7, name: 'Ada' });
    });

    it('in a body that is one input', () => {
      const list = { type: 'array', items: schema };
      expect(examplesOf({ schema: { ...list, example: [full] } })).toEqual({ body: [[sendable]] });
      expect(examplesOf({ schema: list, example: [full] }, { includeExamples: true })).toEqual({ body: [[sendable]] });
      const union = { oneOf: [schema, { type: 'string' }], examples: [full, 'Rex'] };
      expect(examplesOf({ schema: union })).toEqual({ body: [sendable, 'Rex'] });
      // One variant sends an `id`: the example can be one of it
      const other = { oneOf: [schema, { type: 'object', properties: { id: {} } }], examples: [{ id: '1' }] };
      expect(examplesOf({ schema: other })).toEqual({ body: [{ id: '1' }] });
    });

    it('and none at all when it takes too long to read', () => {
      const options = { schemaConversion: { maxNodes: 40 }, includeExamples: true };
      const rows = Array.from({ length: 200 }, () => full);
      const list = { type: 'array', items: schema };
      const media = { schema: { ...list, example: rows } };
      const split = { schema: { type: 'object', properties: { rows: list } }, example: { rows } };
      expect(examplesOf(media, options)).toEqual({ body: undefined });
      expect(examplesOf({ ...media, example: rows }, options)).toEqual({ body: undefined });
      expect(examplesOf(split, options)).toEqual({ rows: undefined });
      expect(examplesOf(split, { includeExamples: true })).toEqual({ rows: [rows.map(() => sendable)] });
    });

    it('below the depth the schema is converted to', () => {
      const media = { schema: { ...schema, example: full } };
      expect(examplesOf(media, { schemaConversion: { maxDepth: 1 } })).toEqual({
        name: ['Rex'],
        owner: [{ name: 'Ada' }],
      });
    });
  });
});

describe('ParameterResolver: a body that accepts only {}', () => {
  const closed = { type: 'object', additionalProperties: false };
  const sealed = { type: 'object', unevaluatedProperties: false };
  const id = { type: 'integer', readOnly: true };
  const bodyOf = (schema: unknown, extra: object = {}, contentType = 'application/json') =>
    resolve({ requestBody: { content: { [contentType]: { schema } }, ...extra } });

  it.each([
    ['no properties', closed],
    ['an empty map of properties', { ...closed, properties: {} }],
    ['only readOnly properties', { ...closed, properties: { id }, required: ['id'] }],
    ['a list of one type', { ...closed, type: ['object'] }],
    ['a limit on its properties', { ...closed, maxProperties: 0, not: { required: ['a'] }, 'x-note': 'empty' }],
    ['the closing in an allOf member', { allOf: [closed, { properties: { id } }], description: 'Nothing' }],
    [
      'a member that makes its property readOnly',
      { ...closed, allOf: [{ properties: { id: { type: 'integer' } } }, { allOf: [{ properties: { id } }] }] },
    ],
    ['unevaluatedProperties: false', { type: 'object', unevaluatedProperties: false }],
    ['both, and the type in a member', { allOf: [{ type: 'object' }, closed], unevaluatedProperties: false }],
    // What Zod writes for `z.strictObject({})`
    [
      'the dialect it is written in',
      { $schema: 'https://json-schema.org/draft/2020-12/schema', ...closed, properties: {} },
    ],
    ['a name', { $id: 'https://example.com/empty', $anchor: 'empty', ...closed }],
    ['definitions nothing refers to', { ...closed, $defs: { a: { type: 'string' } }, definitions: { b: {} } }],
    ['x-nullable: false', { ...closed, 'x-nullable': false }],
  ])('is no input when it is optional: %s', (_label, schema) => {
    for (const contentType of ['application/json', 'application/x-www-form-urlencoded']) {
      for (const extra of [{}, { required: false }]) {
        const { inputSchema, mapper } = bodyOf(schema, extra, contentType);
        expect(inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
        expect(mapper).toEqual([]);
      }
    }
  });

  it('stays an input when it is required: a request has to have it', () => {
    const { inputSchema, mapper } = bodyOf(closed, { required: true });

    expect(inputSchema).toMatchObject({ properties: { body: closed }, required: ['body'] });
    expect(mapper).toMatchObject([{ inputKey: 'body', type: 'body', required: true, wholeBody: true }]);
  });

  it.each([
    ['is open', { type: 'object' }],
    ['is open, with only readOnly properties', { type: 'object', properties: { id } }],
    ['takes other properties', { type: 'object', additionalProperties: { type: 'string' } }],
    ['takes properties by a pattern', { ...closed, patternProperties: { '^x-': { type: 'string' } } }],
    ['has properties in a union', { ...closed, oneOf: [{ properties: { a: {} } }, { properties: { b: {} } }] }],
    ['has properties in a condition', { ...closed, if: { minProperties: 1 }, then: { properties: { a: {} } } }],
    ['has properties beside a constraint', { ...closed, properties: { a: {} }, minProperties: 1 }],
    ['has a member that was not resolved', { ...closed, allOf: [{ $ref: '#/components/schemas/Pet' }] }],
    ['takes others by a schema beside unevaluatedProperties', { ...sealed, additionalProperties: { type: 'string' } }],
    ['takes any other beside unevaluatedProperties', { ...sealed, additionalProperties: true }],
    ['is a map in a member', { ...sealed, allOf: [{ additionalProperties: { type: 'string' } }] }],
    ['is opened by a member', { ...sealed, allOf: [{ unevaluatedProperties: true }] }],
    ['has a dynamic reference', { ...sealed, $dynamicRef: '#map' }],
    ['has properties when another is there', { ...sealed, dependentSchemas: { a: { properties: { a: {} } } } }],
    ['evaluates properties in a condition', { ...sealed, if: { properties: { a: {} } } }],
    [
      'says two things of a property',
      { ...sealed, properties: { id }, allOf: [{ properties: { id: { readOnly: false } } }], not: {} },
    ],
    ['has a member that accepts anything', { ...closed, allOf: [true] }],
    ['is no object', { type: 'array', items: {}, additionalProperties: false }],
    ['may be another type', { type: ['object', 'string'], additionalProperties: false }],
    ['may be null', { ...closed, type: ['object', 'null'] }],
    ['may be null in OpenAPI 3.0', { ...closed, nullable: true }],
    ['may be null as in Swagger 2.0, which is read in every version', { ...closed, 'x-nullable': true }],
    ['may be null in a member', { ...closed, allOf: [{ 'x-nullable': true }] }],
    ['has no type, so a text is valid too', { properties: {}, additionalProperties: false }],
    ['has no type, and names a readOnly property', { properties: { id }, additionalProperties: false }],
    ['has a type that is a mistake', { ...closed, type: 'any' }],
    ['has the name of a type in capitals', { ...closed, type: 'Array' }],
    ['has a type that is a mistake in a member', { additionalProperties: false, allOf: [{ type: 'any' }] }],
    ['accepts nothing', false],
  ])('stays an input when it %s', (_label, schema) => {
    const { inputSchema, mapper } = bodyOf(schema);

    expect(Object.keys(inputSchema.properties!)).toEqual(['body']);
    expect(inputSchema.required).toBeUndefined();
    expect(mapper).toMatchObject([{ inputKey: 'body', wholeBody: true, required: false }]);
  });

  it('stays an input when the end of its schema is below the last converted level', () => {
    const schema = { ...sealed, allOf: [{ allOf: [{ allOf: [{ additionalProperties: { type: 'string' } }] }] }] };
    const options = { schemaConversion: { maxDepth: 1 } };
    const { inputSchema } = resolve({ requestBody: { content: { 'application/json': { schema } } } }, [], options);

    expect(Object.keys(inputSchema.properties!)).toEqual(['body']);
  });

  it('is left out only when JSON Schema accepts nothing but {}, in 6,000 generated schemas', () => {
    // A linear congruential generator: the same schemas in every run
    let state = 116;
    const random = (below: number) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
    const oneOf = <T>(...choices: T[]): T => choices[random(choices.length)];
    const map = 'https://example.com/map';
    const properties = () => oneOf<object>({}, { id }, { id }, { a: {} }, { id, a: { type: 'string' } });
    const opening = () => oneOf<unknown>(false, false, false, true, {}, { type: 'string' });
    const list = (depth: number) => Array.from({ length: 1 + random(2) }, () => generated(depth - 1));
    const keywords: Record<string, (depth: number) => unknown> = {
      type: () => oneOf<unknown>('object', 'object', 'object', 'object', ['object', 'null'], 'string'),
      properties,
      additionalProperties: opening,
      unevaluatedProperties: opening,
      required: () => [oneOf('id', 'a')],
      maxProperties: () => random(2),
      allOf: list,
      anyOf: list,
      oneOf: list,
      not: () => ({ required: ['a'] }),
      if: () => ({ properties: properties() }),
      then: (depth) => generated(depth - 1),
      else: (depth) => generated(depth - 1),
      dependentSchemas: (depth) => ({ a: generated(depth - 1) }),
      patternProperties: () => ({ '^a': {} }),
      propertyNames: () => ({ pattern: '^a' }),
      $ref: () => map,
      $dynamicRef: () => map,
      title: () => 'Title',
      $schema: () => 'https://json-schema.org/draft/2020-12/schema',
      $defs: () => ({ a: { properties: { a: {} } } }),
      definitions: () => ({ a: true }),
    };
    const generated = (depth: number): object => {
      const schema: Record<string, unknown> = {};
      for (const [keyword, value] of Object.entries(keywords)) {
        const common = ['type', 'properties', 'additionalProperties', 'unevaluatedProperties', 'allOf'].includes(
          keyword,
        );
        if (random(common ? 2 : 30) === 0 && (depth > 0 || !/Of$|then|else|dependentSchemas/.test(keyword))) {
          schema[keyword] = value(depth);
        }
      }
      return schema;
    };

    const ajv = new Ajv2020({ strict: false, schemas: [{ $id: map, additionalProperties: { type: 'string' } }] });
    // None has `id`, which is readOnly wherever it is named: no request sends it
    const samples = [
      null,
      true,
      1,
      'a',
      [],
      [{}],
      { a: 'a' },
      { a: 1 },
      { a: {} },
      { b: 'b' },
      { b: 1 },
      { a: 'a', b: 1 },
    ];
    let leftOut = 0;
    for (let index = 0; index < 6_000; index++) {
      const schema = generated(2);
      if (Object.keys(bodyOf(schema).inputSchema.properties!).length > 0) continue;
      leftOut++;
      const accepts = ajv.compile(schema);
      expect({ schema, accepted: samples.filter((sample) => accepts(sample)) }).toEqual({ schema, accepted: [] });
    }
    expect(leftOut).toBeGreaterThan(100);
  });

  it('leaves the properties a closed body has as the inputs', () => {
    const { inputSchema, mapper } = bodyOf({ ...closed, properties: { id, name: { type: 'string' } } });

    expect(Object.keys(inputSchema.properties!)).toEqual(['name']);
    expect(mapper).toMatchObject([{ inputKey: 'name', type: 'body' }]);
  });
});
