/**
 * Tests for the agent-readiness lint
 */

import { lintDocument, returnsList } from '../lint';
import { OpenAPIToolGenerator } from '../generator';

/* eslint-disable @typescript-eslint/no-explicit-any */

const codesFor = (doc: any, path?: string): string[] =>
  lintDocument(doc)
    .findings.filter((f) => !path || f.path === path)
    .map((f) => f.code);

describe('lintDocument', () => {
  it('returns no findings for a well-described spec', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'Clean API', version: '1.0.0' },
      paths: {
        '/users': {
          get: {
            operationId: 'listUsers',
            summary: 'List users with cursor-based pagination support.',
            parameters: [
              { name: 'cursor', in: 'query', description: 'Opaque pagination cursor.', schema: { type: 'string' } },
            ],
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
                  },
                },
              },
            },
          },
        },
      },
    };
    const result = lintDocument(doc);

    expect(result.findings).toEqual([]);
    expect(result.counts).toEqual({ error: 0, warning: 0, info: 0 });
  });

  it('flags missing and duplicate operationIds', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/a': {
          get: { summary: 'A perfectly reasonable summary.', responses: { '200': { description: 'OK' } } },
        },
        '/b': {
          get: { operationId: 'dup', summary: 'A perfectly reasonable summary.', responses: { '200': { description: 'OK' } } },
          post: { operationId: 'dup', summary: 'A perfectly reasonable summary.', responses: { '200': { description: 'OK' } } },
        },
      },
    };
    const result = lintDocument(doc);

    expect(result.findings[0].code).toBe('duplicate-operation-id'); // errors sort first
    expect(result.findings[0].severity).toBe('error');
    expect(result.findings[0].message).toContain('GET /b, POST /b');
    expect(codesFor(doc, 'GET /a')).toContain('missing-operation-id');
    expect(result.counts.error).toBe(1);
  });

  it('flags missing, vague, and parameter-less descriptions', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/bare': {
          get: { operationId: 'bareOp', responses: { '200': { description: 'OK' } } },
        },
        '/vague': {
          get: { operationId: 'vagueOp', summary: 'Gets it.', responses: { '200': { description: 'OK' } } },
        },
        '/params': {
          get: {
            operationId: 'paramsOp',
            summary: 'A perfectly reasonable summary.',
            parameters: [
              { name: 'q', in: 'query', schema: { type: 'string' } },
              { name: 'sort', in: 'query', schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    expect(codesFor(doc, 'GET /bare')).toContain('missing-description');
    expect(codesFor(doc, 'GET /vague')).toContain('vague-description');
    const paramFinding = lintDocument(doc).findings.find((f) => f.code === 'missing-parameter-description');
    expect(paramFinding?.message).toContain('q, sort');
  });

  it('flags unpaginated list endpoints but accepts pagination params', () => {
    const listOp = (params: any[]) => ({
      operationId: 'list',
      summary: 'A perfectly reasonable summary.',
      parameters: params,
      responses: {
        '200': {
          description: 'OK',
          content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } },
        },
      },
    });
    const docWith = (params: any[]): any => ({
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: { '/items': { get: listOp(params) } },
    });

    expect(codesFor(docWith([]))).toContain('unpaginated-list');
    expect(
      codesFor(docWith([{ name: 'pageSize', in: 'query', description: 'Max results.', schema: { type: 'integer' } }])),
    ).not.toContain('unpaginated-list');
    // pagination-named PATH params don't count
    expect(
      codesFor(docWith([{ name: 'limit', in: 'path', description: 'Not pagination.', schema: { type: 'string' } }])),
    ).toContain('unpaginated-list');
  });

  it('flags missing success responses, deep schemas, wide schemas, and missing examples', () => {
    const deep = (depth: number): any =>
      depth === 0 ? { type: 'string' } : { type: 'object', properties: { next: deep(depth - 1) } };
    const wideProperties = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`p${i}`, { type: 'string' }]));

    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/no-success': {
          get: { operationId: 'noSuccess', summary: 'A perfectly reasonable summary.', responses: { '404': { description: 'NF' } } },
        },
        '/deep': {
          post: {
            operationId: 'deepOp',
            summary: 'A perfectly reasonable summary.',
            requestBody: { content: { 'application/json': { schema: deep(10), example: { next: {} } } } },
            responses: { '200': { description: 'OK' } },
          },
        },
        '/wide': {
          get: {
            operationId: 'wideOp',
            summary: 'A perfectly reasonable summary.',
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { schema: { type: 'object', properties: wideProperties } } },
              },
            },
          },
        },
        '/no-example': {
          post: {
            operationId: 'noExample',
            summary: 'A perfectly reasonable summary.',
            requestBody: {
              content: { 'application/json': { schema: { type: 'object', properties: { a: { type: 'string' } } } } },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    expect(codesFor(doc, 'GET /no-success')).toContain('missing-success-response');
    expect(codesFor(doc, 'POST /deep')).toContain('deep-schema');
    expect(codesFor(doc, 'POST /deep')).not.toContain('missing-request-example');
    expect(codesFor(doc, 'GET /wide')).toContain('wide-schema');
    expect(codesFor(doc, 'POST /no-example')).toContain('missing-request-example');
  });

  it('flags over-long operationIds', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/x': {
          get: {
            operationId: 'x'.repeat(70),
            summary: 'A perfectly reasonable summary.',
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    expect(codesFor(doc)).toContain('long-operation-id');
  });

  it('survives circular dereferenced schemas', () => {
    const node: any = { type: 'object', properties: {} };
    node.properties.next = node;
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/circ': {
          get: {
            operationId: 'circOp',
            summary: 'A perfectly reasonable summary.',
            responses: { '200': { description: 'OK', content: { 'application/json': { schema: node } } } },
          },
        },
      },
    };

    expect(() => lintDocument(doc)).not.toThrow();
  });

  it('handles $ref path items, ref parameters, ref responses, and empty documents', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/reffed': { $ref: '#/components/pathItems/X' },
        '/mixed': {
          get: {
            operationId: 'mixedOp',
            summary: 'A perfectly reasonable summary.',
            parameters: [{ $ref: '#/components/parameters/P' }],
            responses: { '200': { $ref: '#/components/responses/R' }, '201': { description: 'Created' } },
          },
        },
      },
    };

    expect(() => lintDocument(doc)).not.toThrow();
    expect(lintDocument({ openapi: '3.0.0', info: { title: 'T', version: '1' } } as any).findings).toEqual([]);
  });

  it('sorts findings by severity, then path, then code', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/z': { get: { operationId: 'dup', responses: { '200': { description: 'OK' } } } },
        '/a': { get: { operationId: 'dup', responses: { '200': { description: 'OK' } } } },
      },
    };
    const result = lintDocument(doc);

    expect(result.findings[0].severity).toBe('error');
    const warnings = result.findings.filter((f) => f.severity === 'warning');
    expect(warnings.map((f) => f.path)).toEqual(['GET /a', 'GET /z']);
  });
});

describe('review-fix regressions', () => {
  it('survives circular request-body schemas and detects real examples cycle-safely', () => {
    const node: any = { type: 'object', properties: {} };
    node.properties.child = node; // circular dereferenced schema
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/circ': {
          post: {
            operationId: 'circPost',
            summary: 'A perfectly reasonable summary.',
            requestBody: { content: { 'application/json': { schema: node } } },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    expect(() => lintDocument(doc)).not.toThrow();
    expect(lintDocument(doc).findings.map((f) => f.code)).toContain('missing-request-example');
  });

  it('does not mistake a property NAMED example for an example', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/named': {
          post: {
            operationId: 'namedPost',
            summary: 'A perfectly reasonable summary.',
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { example: { type: 'string' } } },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    expect(lintDocument(doc).findings.map((f) => f.code)).toContain('missing-request-example');
  });

  it('finds examples under items, tuple items, and compositions', () => {
    const bodyDoc = (schema: any): any => ({
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/x': {
          post: {
            operationId: 'postX',
            summary: 'A perfectly reasonable summary.',
            requestBody: { content: { 'application/json': { schema } } },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    });
    const hasFinding = (schema: any) =>
      lintDocument(bodyDoc(schema)).findings.some((f) => f.code === 'missing-request-example');

    expect(hasFinding({ type: 'array', items: { type: 'string', example: 'a' } })).toBe(false);
    expect(hasFinding({ type: 'array', items: [{ type: 'string', example: 'a' }] })).toBe(false);
    expect(hasFinding({ allOf: [{ type: 'object', properties: { a: { type: 'string', example: 'x' } } }] })).toBe(false);
    expect(hasFinding({ type: 'array', items: [{ type: 'string' }] })).toBe(true);
  });

  it('finds nested schema-level examples', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/nested': {
          post: {
            operationId: 'nestedPost',
            summary: 'A perfectly reasonable summary.',
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { name: { type: 'string', example: 'Ada' } } },
                },
              },
            },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    expect(lintDocument(doc).findings.map((f) => f.code)).not.toContain('missing-request-example');
  });

  it('accepts 2XX range codes as success responses', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/range': {
          get: {
            operationId: 'rangeGet',
            summary: 'A perfectly reasonable summary.',
            responses: {
              '2XX': { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } },
            },
          },
        },
      },
    };

    expect(lintDocument(doc).findings.map((f) => f.code)).not.toContain('missing-success-response');
  });

  it('sees path-item-level parameters for pagination and description checks', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/items': {
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer' } }, // no description
          ],
          get: {
            operationId: 'listItems',
            summary: 'A perfectly reasonable summary.',
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } },
              },
            },
          },
        },
      },
    };
    const codes = lintDocument(doc).findings.map((f) => f.code);

    expect(codes).not.toContain('unpaginated-list'); // path-level 'limit' counts
    expect(codes).toContain('missing-parameter-description'); // and gets checked
  });

  it('checks the parameters that apply: an operation parameter overrides the path-level one', () => {
    const doc: any = {
      openapi: '3.1.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/items': {
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer' } }, // overridden: not checked
            { name: 'X-Tenant', in: 'header', schema: { type: 'string' } }, // overridden in another case
            { name: 'sort', in: 'query', schema: { type: 'string' } }, // applies
          ],
          get: {
            operationId: 'listItems',
            summary: 'A perfectly reasonable summary.',
            parameters: [
              { name: 'limit', in: 'query', description: 'Page size.', schema: { type: 'integer' } },
              { name: 'x-tenant', in: 'header', description: 'Tenant.', schema: { type: 'string' } },
              { name: 'q', in: 'query', schema: { type: 'string' } },
              { name: 'q', in: 'query', description: 'Search terms.', schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const findings = lintDocument(doc).findings.filter((f) => f.code === 'missing-parameter-description');
    expect(findings.map((f) => f.message)).toEqual(['Parameter(s) without description: sort.']);
  });
});

describe('shared dereferenced nodes', () => {
  it('measures a shared deep component at full depth from every reference site', () => {
    // dereferenceInternal reuses ONE object per component — simulate that
    const deep = (depth: number): any =>
      depth === 0 ? { type: 'string' } : { type: 'object', properties: { next: deep(depth - 1) } };
    const shared = deep(10);
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/first': {
          post: {
            operationId: 'firstPost',
            summary: 'A perfectly reasonable summary.',
            requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { a: shared }, example: {} } } } },
            responses: { '200': { description: 'OK' } },
          },
        },
        '/second': {
          post: {
            operationId: 'secondPost',
            summary: 'A perfectly reasonable summary.',
            requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { b: shared }, example: {} } } } },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };
    const findings = lintDocument(doc).findings.filter((f) => f.code === 'deep-schema');

    // BOTH operations report the deep schema, not just the first visitor
    expect(findings.map((f) => f.path).sort()).toEqual(['POST /first', 'POST /second']);
  });
});

describe('lintDocument edge shapes', () => {
  it('handles degenerate media entries, tuple items, type arrays, and same-path ordering', () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/edge': {
          get: { operationId: 'edgeOp' }, // no prose, no responses at all
          post: {
            operationId: 'edgePost',
            summary: 'A perfectly reasonable summary.',
            requestBody: {
              content: {
                'application/json': null, // degenerate media entry
                'text/plain': {}, // media without schema or example
                'application/xml': {
                  schema: {
                    allOf: [{ type: 'object', properties: { t: { type: 'string' } } }],
                    items: [{ type: 'string' }], // tuple-style items
                  },
                },
              },
            },
            responses: {
              '200': { description: 'OK', content: { 'application/json': null, 'text/plain': {} } },
            },
          },
        },
        '/multi': {
          get: {
            operationId: 'multiWarn',
            // no prose -> missing-description; an unpaginated list of deep objects
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'array',
                      items: (function deep(depth: number): any {
                        return depth === 0
                          ? { type: 'string' }
                          : { type: 'object', properties: { next: deep(depth - 1) } };
                      })(9),
                    },
                  },
                },
              },
            },
          },
        },
        '/typed': {
          get: {
            operationId: 'typedList',
            summary: 'A perfectly reasonable summary.',
            responses: {
              '200': {
                description: 'OK',
                content: {
                  'application/json': { schema: { type: ['array', 'null'], items: { type: 'string' } } },
                },
              },
            },
          },
        },
      },
    };
    const result = lintDocument(doc);
    const codes = result.findings.map((f) => f.code);

    // nullable type ARRAYS still count as list responses
    expect(result.findings.some((f) => f.code === 'unpaginated-list' && f.path === 'GET /typed')).toBe(true);
    // degenerate media entries neither crash nor produce false examples
    expect(codes).toContain('missing-request-example');
    // two same-path warnings sort by code
    const edgeWarnings = result.findings.filter((f) => f.path === 'GET /edge' && f.severity === 'warning');
    expect(edgeWarnings.map((f) => f.code)).toEqual(['missing-description', 'missing-success-response']);
    // three same-path warnings force code comparisons in both directions
    const multiWarnings = result.findings.filter((f) => f.path === 'GET /multi' && f.severity === 'warning');
    expect(multiWarnings.map((f) => f.code)).toEqual(['deep-schema', 'missing-description', 'unpaginated-list']);
  });
});

describe('lintDocument operations in OpenAPI 3.2 places', () => {
  const listResponses = {
    '200': {
      description: 'OK',
      content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } },
    },
  };
  const bare = (): any => ({ responses: { '200': { description: 'OK' } } });
  const docWith = (pathItem: any, openapi: unknown = '3.2.0'): any => ({
    openapi,
    info: { title: 'T', version: '1' },
    paths: { '/items': pathItem },
  });

  it('lints the query operation and labels it QUERY', () => {
    const result = lintDocument(docWith({ query: bare() }));

    expect(result.findings.map((f) => [f.code, f.path])).toEqual([
      ['missing-description', 'QUERY /items'],
      ['missing-operation-id', 'QUERY /items'],
    ]);
  });

  it('lints additionalOperations and labels each with its method as written', () => {
    const result = lintDocument(docWith({ additionalOperations: { LINK: bare(), purge: bare() } }));

    expect(result.findings.map((f) => f.path)).toEqual([
      'LINK /items',
      'LINK /items',
      'purge /items',
      'purge /items',
    ]);
  });

  it('keeps the fixed methods first, in their order, then query, then additional operations by key', () => {
    const result = lintDocument(
      docWith({
        additionalOperations: { LINK: { ...bare(), operationId: 'same' }, BIND: { ...bare(), operationId: 'same' } },
        query: { ...bare(), operationId: 'same' },
        delete: { ...bare(), operationId: 'same' },
        get: { ...bare(), operationId: 'same' },
      }),
    );
    const duplicate = result.findings.find((f) => f.code === 'duplicate-operation-id')!;
    const labels = duplicate.message.replace(/^.*operations: /, '').replace(/\.$/, '').split(', ');

    expect(labels).toEqual(['GET /items', 'DELETE /items', 'QUERY /items', 'BIND /items', 'LINK /items']);
    expect(duplicate.path).toBe('GET /items');
  });

  it.each([
    ['query', { query: { operationId: 'search', summary: 'Search items by body.', responses: listResponses } }],
    ['get', { get: { operationId: 'search', summary: 'Search items by body.', responses: listResponses } }],
  ])('flags an unpaginated list on %s with the method in the message', (method, pathItem) => {
    const findings = lintDocument(docWith(pathItem)).findings.filter((f) => f.code === 'unpaginated-list');

    expect(findings).toHaveLength(1);
    expect(findings[0].path).toBe(`${method.toUpperCase()} /items`);
    expect(findings[0].message.startsWith(`${method.toUpperCase()} returns an array`)).toBe(true);
  });

  it('accepts a pagination parameter on query', () => {
    const query = {
      operationId: 'search',
      summary: 'Search items by body.',
      parameters: [{ name: 'limit', in: 'query', description: 'Max results.', schema: { type: 'integer' } }],
      responses: listResponses,
    };

    expect(lintDocument(docWith({ query })).findings.map((f) => f.code)).not.toContain('unpaginated-list');
  });

  it('does not apply the pagination rule to an additional operation', () => {
    const link = { operationId: 'link', summary: 'Link two items.', responses: listResponses };

    expect(lintDocument(docWith({ additionalOperations: { LINK: link } })).findings.map((f) => f.code)).not.toContain(
      'unpaginated-list',
    );
  });

  it('ignores hostile additionalOperations keys and values without throwing', () => {
    const additionalOperations = JSON.parse(
      '{"constructor": {"operationId": "ctor"}, "__proto__": {"operationId": "proto"}, "CONNECT": {}, "bad method": {}, "": {}, "line\\r\\nbreak": {}, "GET": {}, "text": "not an operation"}',
    );
    const result = lintDocument(docWith({ additionalOperations }));

    // only the two token-valid keys that name no fixed field and are not CONNECT are operations
    expect(result.findings.filter((f) => f.code === 'missing-description').map((f) => f.path)).toEqual([
      '__proto__ /items',
      'constructor /items',
    ]);
    expect(result.findings.some((f) => f.path.startsWith('GET'))).toBe(false);
  });

  it('does not read operations off the prototype of a path item', () => {
    const pathItem = Object.create({ get: bare(), additionalOperations: { LINK: bare() } });

    expect(lintDocument(docWith(pathItem)).findings).toEqual([]);
  });

  it('ignores a path item that is not an object', () => {
    expect(lintDocument(docWith([bare()])).findings).toEqual([]);
  });
});

describe('lintDocument operations follow the declared version', () => {
  const bare = (): any => ({ responses: { '200': { description: 'OK' } } });
  const pathItem = (): any => ({ get: bare(), query: bare(), additionalOperations: { LINK: bare() } });
  const labelsFor = (openapi: unknown): string[] => {
    const doc: any = { openapi, info: { title: 'T', version: '1' }, paths: { '/items': pathItem() } };
    // findings are sorted by path
    return [...new Set(lintDocument(doc).findings.map((f) => f.path))];
  };

  it.each(['3.2.0', '3.2.1', '3.2.0-rc1', '3.3.0', '3.12.4'])(
    'lints query and additionalOperations in a document declaring %s',
    (openapi) => {
      expect(labelsFor(openapi)).toEqual(['GET /items', 'LINK /items', 'QUERY /items']);
    },
  );

  it.each(['3.0.0', '3.0.3', '3.1.0', '3.1.1'])(
    'ignores query and additionalOperations in a document declaring %s',
    (openapi) => {
      expect(labelsFor(openapi)).toEqual(['GET /items']);
    },
  );

  it.each([
    ['no version', undefined],
    ['a malformed version', 'banana'],
    ['a version that is not a string', 3.2],
    ['a version with no patch', '3.2'],
    ['another major version', '4.0.0'],
  ])('reads only the eight historical methods when the document has %s', (_label, openapi) => {
    expect(labelsFor(openapi)).toEqual(['GET /items']);
  });

  it('reads only the eight historical methods for a Swagger 2.0 document', () => {
    const doc: any = { swagger: '2.0', info: { title: 'T', version: '1' }, paths: { '/items': pathItem() } };

    expect([...new Set(lintDocument(doc).findings.map((f) => f.path))]).toEqual(['GET /items']);
  });

  it('applies the same rule through generator.lint()', async () => {
    const lint = async (openapi: string) =>
      [
        ...new Set(
          (
            await (
              await OpenAPIToolGenerator.fromJSON(
                { openapi, info: { title: 'T', version: '1' }, paths: { '/items': pathItem() } } as any,
                { validate: false },
              )
            ).lint()
          ).findings.map((f) => f.path),
        ),
      ];

    expect(await lint('3.1.0')).toEqual(['GET /items']);
    expect(await lint('3.2.0')).toEqual(['GET /items', 'LINK /items', 'QUERY /items']);
  });
});

describe('lintDocument on malformed input', () => {
  const clean = (): any => ({
    operationId: 'listThings',
    summary: 'A perfectly reasonable summary.',
    responses: { '200': { description: 'OK' } },
  });
  const docWith = (paths: unknown): any => ({ openapi: '3.0.0', info: { title: 'T', version: '1' }, paths });
  const codes = (doc: any): string[] => lintDocument(doc).findings.map((f) => f.code);

  it('takes no summary or description that generation does not use (issue #122)', () => {
    const operation = { ...clean(), summary: 20242024202420242024, description: { text: 'A perfectly reasonable text.' } };
    expect(codes(docWith({ '/a': { get: operation } }))).toContain('missing-description');
  });

  it.each([
    ['a string', 'abc'],
    ['a number', 5],
    ['a boolean', true],
    ['null', null],
    ['an array', [{ '/x': { get: clean() } }]],
  ])('skips paths that is %s', (_label, paths) => {
    expect(lintDocument(docWith(paths))).toEqual({ findings: [], counts: { error: 0, warning: 0, info: 0 } });
  });

  it.each([
    ['null', null],
    ['a string', 'abc'],
    ['an array', [clean()]],
    ['undefined', undefined],
  ])('skips a document that is %s', (_label, document) => {
    expect(lintDocument(document as any).findings).toEqual([]);
  });

  it.each([
    ['a string', 'abc'],
    ['a number', 5],
    ['a boolean', false],
    ['null', null],
    ['an array', [clean()]],
  ])('skips a path item that is %s and still lints the other paths', (_label, pathItem) => {
    const doc = docWith({ '/bad': pathItem, '/good': { get: { responses: {} } } });

    expect(lintDocument(doc).findings.map((f) => f.path)).not.toContain('GET /bad');
    expect(codes(doc)).toContain('missing-operation-id');
  });

  it.each([
    ['an object', {}],
    ['a string', 'abc'],
    ['a number', 5],
    ['null', null],
  ])('ignores path-level parameters that are %s', (_label, parameters) => {
    expect(codes(docWith({ '/x': { parameters, get: clean() } }))).toEqual([]);
  });

  it.each([
    ['an object', {}],
    ['a string', 'abc'],
    ['a number', 5],
    ['null', null],
  ])('ignores operation-level parameters that are %s', (_label, parameters) => {
    expect(codes(docWith({ '/x': { get: { ...clean(), parameters } } }))).toEqual([]);
  });

  it.each([[null], [5], ['abc'], [[]], [true]])('skips the parameter entry %j', (entry) => {
    const described = { name: 'id', in: 'path', description: 'The id.', schema: { type: 'string' } };
    const doc = docWith({
      '/x': { parameters: [entry, described], get: { ...clean(), parameters: [entry, described] } },
    });

    expect(codes(doc)).toEqual([]);
  });

  it('still reports the undescribed parameters next to skipped entries', () => {
    const doc = docWith({
      '/x': { parameters: [null, { name: 'a', in: 'query' }], get: { ...clean(), parameters: [5, { name: 'b', in: 'query' }] } },
    });

    expect(lintDocument(doc).findings.map((f) => f.message)).toEqual(['Parameter(s) without description: a, b.']);
  });

  it.each([[undefined], [null], [5], [{}]])('still reports an undescribed parameter whose location is %j', (location) => {
    const doc = docWith({ '/x': { get: { ...clean(), parameters: [{ name: 'a', in: location }] } } });

    expect(lintDocument(doc).findings.map((f) => f.message)).toEqual(['Parameter(s) without description: a.']);
  });

  it.each([[5], [{ length: 100 }], [['x'.repeat(70)]], [true]])(
    'treats the operationId %j, which is not a string, as missing',
    (operationId) => {
      const doc = docWith({ '/x': { get: { ...clean(), operationId } } });

      expect(codes(doc)).toEqual(['missing-operation-id']);
    },
  );

  it('lints the same shapes through generator.lint()', async () => {
    const doc = docWith({
      '/string': 'abc',
      '/null': null,
      '/params': {
        parameters: {},
        get: { ...clean(), parameters: [null, { name: 'q', in: 'query' }] },
      },
    });
    const result = await (await OpenAPIToolGenerator.fromJSON(doc, { validate: false })).lint();

    expect(result.findings.map((f) => [f.code, f.path])).toEqual([['missing-parameter-description', 'GET /params']]);
  });

  it('lints a document whose paths is not an object through generator.lint()', async () => {
    const result = await (await OpenAPIToolGenerator.fromJSON(docWith('abc'), { validate: false })).lint();

    expect(result.findings).toEqual([]);
  });
});

describe('generator.lint()', () => {
  it('lints the overlay-patched document', async () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/a': { get: { operationId: 'getA', responses: { '200': { description: 'OK' } } } },
      },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(doc, {
      overlays: {
        overlay: '1.0.0',
        actions: [
          { target: "$.paths['/a'].get", update: { summary: 'A perfectly reasonable overlay-added summary.' } },
        ],
      },
    });
    const result = await generator.lint();

    // the missing-description finding is fixed by the overlay before linting
    expect(result.findings.map((f) => f.code)).not.toContain('missing-description');
    expect(result.findings).toEqual([]);
  });
});

describe('lintDocument on deeply nested schemas (issue #50)', () => {
  it('measures a schema 20000 levels deep and finds an example at its bottom', () => {
    let schema: any = { type: 'string', example: 'x' };
    for (let i = 0; i < 20000; i++) schema = { type: 'object', properties: { next: schema } };
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/deep': {
          post: {
            operationId: 'postDeep',
            summary: 'A perfectly reasonable summary.',
            requestBody: { content: { 'application/json': { schema } } },
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    };

    const findings = lintDocument(doc).findings;

    expect(findings.find((f) => f.code === 'deep-schema')?.message).toContain('depth 20001');
    expect(findings.map((f) => f.code)).not.toContain('missing-request-example');
  });
});

describe('lintDocument on a Swagger 2.0 document', () => {
  it('lints its OpenAPI 3.0 conversion, as generator.lint() does', async () => {
    const swagger: any = {
      swagger: '2.0',
      info: { title: 'Pets', version: '1' },
      host: 'api.example.com',
      paths: {
        '/pets': {
          get: {
            operationId: 'listPets',
            summary: 'List every pet of the store',
            responses: { 200: { description: 'ok', schema: { type: 'array', items: { type: 'string' } } } },
          },
          post: {
            operationId: 'createPet',
            summary: 'Create a pet in the store',
            parameters: [{ name: 'pet', in: 'body', schema: { type: 'object', properties: { name: { type: 'string' } } } }],
            responses: { 201: { description: 'created' } },
          },
        },
      },
    };
    const codes = lintDocument(swagger).findings.map((f) => [f.code, f.path]);
    // The response schema and the request body are read from their 3.0 places
    expect(codes).toEqual([
      ['unpaginated-list', 'GET /pets'],
      ['missing-request-example', 'POST /pets'],
    ]);
    const generator = await OpenAPIToolGenerator.fromJSON(swagger);
    expect(await generator.lint()).toEqual(lintDocument(swagger));
  });

  it('is one error, not a clean result, when the conversion is abandoned at MAX_CONVERSION_ENTRIES', async () => {
    // 100 operations, each with its own 32-type produces list, x 330 shared responses: 1,056,000 content entries
    const types = Array.from({ length: 32 }, (_, i) => `application/vnd.t${i}+json`);
    const responses = Object.fromEntries(
      Array.from({ length: 330 }, (_, i) => [String(200 + i), { description: 'r', schema: { type: 'string' } }]),
    );
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) paths[`/p${i}`] = { get: { produces: [...types], responses } };
    const swagger: any = { swagger: '2.0', info: { title: 'T', version: '1' }, host: 'api.example.com', paths };

    const result = lintDocument(swagger);
    expect(result.counts).toEqual({ error: 1, warning: 0, info: 0 });
    expect(result.findings).toEqual([
      {
        severity: 'error',
        code: 'swagger-conversion-too-large',
        message:
          'The Swagger 2.0 document cannot be converted to OpenAPI 3.0: it needs more than 1000000 media type, ' +
          'encoding, header and form property entries (MAX_CONVERSION_ENTRIES), as its `consumes`, `produces` and ' +
          'path-level parameters apply to every operation, and an object counts in every place that shares it. ' +
          'No operation was linted, and no tool can be generated from it.',
        path: '',
        hint: 'Shorten the root `consumes`/`produces` lists (or give the operations their own), or convert the document to OpenAPI 3 first.',
      },
    ]);
    // generator.lint() refuses the same document with the ParseError generation throws
    const generator = await OpenAPIToolGenerator.fromJSON(swagger, { validate: false });
    await expect(generator.lint()).rejects.toMatchObject({ context: { code: 'SWAGGER_CONVERSION_TOO_LARGE' } });
  });
});

describe('the parameters that page a list (issue #118)', () => {
  const string = { type: 'string' };
  const date = { type: 'string', format: 'date' };
  const pets = { 'application/json': { schema: { type: 'array', items: string } } };
  // Each name the library knew before, and each one the issue lists that needs no second beside it
  const alone = (names: string): Array<[string[]]> => names.split(' ').map((name) => [[name]]);

  /** Whether lint warns, and the hint of the tool: both read the names in one way */
  const paging = async (parameters: Array<string | { name: string; schema?: object; in?: string }>) => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.0.3',
      info: { title: 'Pets', version: '1' },
      paths: {
        '/pets': {
          get: {
            operationId: 'listPets',
            parameters: parameters.map((parameter) => ({
              in: 'query',
              schema: string,
              ...(typeof parameter === 'string' ? { name: parameter } : parameter),
            })),
            responses: { 200: { description: 'Pets', content: pets } },
          },
        },
      },
    } as any);
    const [tool] = await generator.generateTools();
    const { paginationParams, largeResponseRisk } = tool.metadata.responseHints!;
    const warned = (await generator.lint()).findings.some(({ code }) => code === 'unpaginated-list');
    // A tool is a risk exactly when lint warns about it
    expect(largeResponseRisk ?? false).toBe(warned);
    return { warned, paginationParams };
  };

  it.each([
    [['limit', 'offset']],
    [['pageToken', 'maxResults']],
    [['$top', '$skip']],
    [['page[number]', 'page[size]']],
    [['page[cursor]', 'page[limit]']],
    [['page[offset]', 'page[after]', 'page[before]']],
    [['perPage', 'pageNumber']],
    [['per-page', 'page_number']],
    [['limit', 'starting_after', 'ending_before']],
    [['startIndex', 'Marker']],
    [['skip', 'take']],
    [['limit', 'skip']],
    [['first', 'last']],
    [['first', 'after']],
    [['PAGE', 'Per_Page', 'PageSize']],
    ...alone('page limit offset cursor per_page pagesize page_size after before'),
    ...alone('pageToken maxResults $top page[number] page[size] perPage pageNumber starting_after'),
    ...alone('$skiptoken nextToken next_token continuationToken marker per-page page_number startIndex startAt'),
  ])('reads %p as paging, and keeps the names as written', async (names) => {
    expect(await paging(names)).toEqual({ warned: false, paginationParams: names });
  });

  it.each([
    ['a credential', ['token']],
    ['a filter whose name only holds one', ['created_after', 'filter[before]', 'rate_limit', 'homepage', 'page_title']],
    ['another word of letters outside ASCII', ['limité', 'página', 'ページpage']],
    ['one that needs a second beside it', ['skip']],
    ['one that needs a second beside it', ['take']],
    ['one that needs a second beside it', ['first']],
    ['one that needs a second beside it', ['last']],
    ['two spellings of one name', ['last', 'Last']],
    ['a date to start at', [{ name: 'start_at', schema: date }, 'end_at']],
    ['a moment to start at', [{ name: 'startAt', schema: { type: 'string', format: 'date-time', nullable: true } }]],
    ['a date or null to start at', [{ name: 'start_at', schema: { anyOf: [date, { type: 'null' }] } }]],
    ['a header', [{ name: 'pageToken', in: 'header' }]],
  ])('does not read %s as paging: %j', async (_label, parameters) => {
    expect(await paging(parameters)).toEqual({ warned: true, paginationParams: undefined });
  });

  it('leaves the other parameters out of the hint', async () => {
    const parameters = ['q', 'pageToken', 'token', 'sort', 'take', { name: 'start_at', schema: date }];
    expect(await paging(parameters)).toEqual({ warned: false, paginationParams: ['pageToken', 'take'] });
  });

  it('still reads `after` and `before` as paging when they are dates: a list can go on from the date of its last item', async () => {
    expect(await paging([{ name: 'before', schema: date }])).toEqual({ warned: false, paginationParams: ['before'] });
  });
});

describe('unpaginated-list is about a GET that returns a list (issue #127)', () => {
  const string = { type: 'string' };
  const object = (properties: object) => ({ type: 'object', properties });
  const list = (items: unknown, more: object = {}) => ({ type: 'array', items, ...more });
  const pet = object({ name: string });
  const json = (schema: unknown) => ({ description: 'JSON', content: { 'application/json': { schema } } });

  const lint = (responses: unknown) =>
    lintDocument({ openapi: '3.1.0', info: { title: 'T', version: '1' }, paths: { '/pets': { get: { responses } } } });
  const warned = (responses: unknown) => lint(responses).findings.some(({ code }) => code === 'unpaginated-list');

  it.each<[string, unknown]>([
    ['a list', list(pet)],
    ['a list of strings', list(string)],
    ['a list that can be null', { type: ['array', 'null'], items: pet }],
    ['a list described in parts', { allOf: [{ type: 'array' }, { items: pet }] }],
    ['a list or one pet', { oneOf: [object({ id: string }), list(pet)] }],
    ['a page', object({ data: list(pet), next: string })],
    ['a page with its errors and messages', object({ result: list(pet), errors: list(pet), messages: list(pet) })],
    ['a page of JSON:API with related objects', object({ data: list(pet), included: list(pet) })],
    ['a page with a list of strings', object({ data: list(pet), columns: list(string) })],
    ['a page with a short list', object({ data: list(pet), top: list(pet, { maxItems: 3 }) })],
    ['a page made of parts', { allOf: [object({ total: string }), object({ data: list(pet) })] }],
    ['a list two parts describe', { allOf: [object({ data: { type: 'array' } }), object({ data: { items: pet } })] }],
    ['pages of two kinds', { anyOf: [object({ data: list(pet) }), object({ data: list(object({ age: string })) })] }],
    ['a page of several kinds of objects', object({ data: list({ oneOf: [string, { allOf: [pet] }] }) })],
    ['a page of objects without a type', object({ data: list({ properties: { name: string } }) })],
    ['a page whose list can be null', object({ data: { anyOf: [list(pet), { type: 'null' }] } })],
    ['a page of a document that is not dereferenced', object({ data: list({ $ref: '#/components/schemas/Pet' }) })],
  ])('warns for %s', (_label, schema) => {
    expect(warned({ 200: json(schema) })).toBe(true);
  });

  const cyclic: any = { allOf: [object({ name: string })] };
  cyclic.allOf.push(cyclic, object({ parent: cyclic }));

  it.each<[string, unknown]>([
    ['one pet', pet],
    ['one pet with tags', object({ name: string, tags: list(string) })],
    ['one pet with an id and one list of objects', object({ id: string, visits: list(pet) })],
    ['one pet whose id another part has', { allOf: [object({ id: string }), object({ visits: list(pet) })] }],
    ['one thing with several lists of objects', object({ users: list(pet), roles: list(pet) })],
    ['a list with a limit', list(pet, { maxItems: 3 })],
    ['a list with a limit another part has', { allOf: [list(pet), { maxItems: 3 }] }],
    ['a page with a limit', object({ data: list(pet, { maxItems: 100 }) })],
    ['a list further down', object({ data: object({ items: list(pet) }) })],
    ['errors alone', object({ errors: list(pet) })],
    ['messages alone', object({ messages: list(pet) })],
    ['a list of anything', object({ data: list({}) })],
    ['a map of lists', { type: 'object', additionalProperties: list(pet) }],
    ['a schema that holds itself', cyclic],
    ['properties that are none', { type: 'object', properties: [list(pet)] }],
    ['parts and items that are none', { allOf: [null, 'x', object({ data: list(null) })] }],
    ['no schema', undefined],
  ])('does not warn for %s', (_label, schema) => {
    expect(warned({ 200: json(schema) })).toBe(false);
  });

  it('reads every 2xx response, and the default one only when no 2xx is described', () => {
    expect(warned({ 200: json(pet), 203: json(list(pet)) })).toBe(true);
    expect(warned({ '2xx': json(list(pet)) })).toBe(true);
    expect(warned({ default: json(list(pet)) })).toBe(true);
    expect(warned({ 404: json(pet), default: json(list(pet)) })).toBe(true);

    expect(warned({ 200: json(pet), default: json(list(pet)) })).toBe(false);
    expect(warned({ '2XX': json(pet), default: json(list(pet)) })).toBe(false);
    expect(warned({ 204: { description: 'None' }, default: json(object({ data: list(pet) })) })).toBe(false);
    expect(warned({ 200: json(pet), 400: json(list(pet)) })).toBe(false);
  });

  it('still measures the depth and width of a default response beside a success', () => {
    const wide = object(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`p${i}`, string])));

    expect(lint({ 200: json(pet), default: json(wide) }).findings.map(({ code }) => code)).toContain('wide-schema');
  });
});

describe('returnsList within a limit, as the score reads all responses of a document', () => {
  const order = { type: 'object', properties: { id: { type: 'string' } } };
  const page = {
    allOf: [{ description: 'A page of orders.' }, { type: 'object' }],
    properties: { orders: { type: 'array', items: { anyOf: [order, order] } }, total: { type: 'integer' } },
  };
  const read = (left: number) => {
    const reads = { left };
    return { isList: returnsList(page, reads), count: left - reads.left };
  };

  it('counts each schema and each property it reads', () => {
    // The page with its two parts, its two properties, the schema of each, and the items with their two alternatives
    expect(read(100)).toEqual({ isList: true, count: 3 + 2 + 2 + 3 });
  });

  it('reads nothing past the limit', () => {
    expect(read(9).isList).toBe(true);
    // The page itself uses up the limit of 0: neither its parts nor its properties are listed
    expect(read(0)).toEqual({ isList: false, count: 1 });
  });

  it('lists what several parts share no more once the limit is reached', () => {
    let listed = 0;
    const properties = { ...page.properties, get id() { listed++; return {}; } };
    const copy = () => Object.defineProperties({}, Object.getOwnPropertyDescriptors(properties));
    const parts = { allOf: Array.from({ length: 10 }, () => ({ properties: copy() })) };

    returnsList(parts, { left: 100 });
    expect(listed).toBe(10);
    listed = 0;
    // The parts take 11 reads, and their properties 3 each time
    returnsList(parts, { left: 11 + 3 });
    expect(listed).toBe(2);
  });

  it('reads the properties that several answers wrap once', () => {
    const known = new Map();
    const count = (schema: object) => {
      const reads = { left: 100 };
      return [returnsList(schema, reads, known), 100 - reads.left];
    };
    // The wrapper, the page with its two parts, its two properties, the schema of each, and the items with two alternatives
    expect(count({ allOf: [page] })).toEqual([true, 2 + 2 + 2 + 2 + 3]);
    expect(count({ description: 'Another wrapper', allOf: [page] })).toEqual([true, 2 + 2]);
    // With properties of its own beside them it is another object
    expect(count({ allOf: [page], properties: { id: {} } })).toEqual([false, 2 + 2 + 1 + 2]);
  });
});

describe('lintDocument reads what operations share once', () => {
  const string = { type: 'string' };
  const object = (properties: object) => ({ type: 'object', properties });
  const json = (schema: unknown) => ({ description: 'JSON', content: { 'application/json': { schema } } });
  const chain = (levels: number): object => (levels > 1 ? object({ next: chain(levels - 1) }) : string);
  const nested = (levels: number, wrap: (next: object) => object): object =>
    levels > 0 ? wrap(nested(levels - 1, wrap)) : string;

  /** Lints a POST for each path. */
  const lint = (operations: Record<string, object>) =>
    lintDocument({
      openapi: '3.1.0',
      info: { title: 'T', version: '1' },
      paths: Object.fromEntries(Object.entries(operations).map(([path, operation]) => [path, { post: operation }])),
    }).findings;
  const about = (findings: ReturnType<typeof lint>, path: string) =>
    findings.filter((finding) => finding.path === path).map(({ code }) => code);

  type Count = <T>(value: T) => T;
  const counted = (count: Count) => ({
    get properties() {
      return count({ name: string });
    },
  });
  const countedMedia = (count: Count) => ({
    content: {
      'application/json': {
        get schema() {
          return count(string);
        },
        get example() {
          return count(undefined);
        },
      },
    },
  });
  const holdsItself = (count: Count) => {
    const schema = {
      get properties() {
        return count({ again: schema as object });
      },
    };
    return schema;
  };

  it.each<[string, (count: Count) => object, (shared: object) => object]>([
    ['a schema that each wraps in its own', counted, (shared) => ({ requestBody: json({ allOf: [shared] }) })],
    ['a schema that holds itself', holdsItself, (shared) => ({ requestBody: json(shared) })],
    ['one that each wraps in its own', holdsItself, (shared) => ({ requestBody: json({ allOf: [shared] }) })],
    ['the schema of a response', counted, (shared) => ({ responses: { 200: json(shared) } })],
    ['the media types of a body', countedMedia, (shared) => ({ requestBody: shared })],
    ['the media types of a response', countedMedia, (shared) => ({ responses: { 200: shared } })],
    ['all responses', (count) => ({ get 200() { return count(json(string)); } }), (shared) => ({ responses: shared })],
  ])('%s', (_label, make, use) => {
    const timesRead = (operations: number): number => {
      let times = 0;
      const shared = make((value) => {
        times++;
        return value;
      });
      lint(Object.fromEntries(Array.from({ length: operations }, (_, index) => [`/${index}`, use(shared)])));
      return times;
    };

    expect(timesRead(1)).toBeGreaterThan(0);
    expect(timesRead(50)).toBe(timesRead(1));
  });

  it('says of a cycle what it says when only one operation enters it', () => {
    // Each holds the other, which is a level further down with all it holds
    const wide = Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`p${index}`, string]));
    const parent: any = object({ ...wide, deep: chain(8) });
    const child = object({ parent, name: string });
    parent.properties = { child, ...parent.properties };
    parent.example = {};
    // The parent is read first: in it, the child ends where the cycle does
    const operations = {
      '/1': { requestBody: json(parent) },
      '/2': { requestBody: json(child) },
      '/3': { requestBody: json(parent) },
    };

    const together = lint(operations);

    const depth = (path: string) => together.find((f) => f.path === path && f.code === 'deep-schema')?.message;
    expect(depth('POST /1')).toContain('reaches depth 9 ');
    expect(depth('POST /2')).toContain('reaches depth 10 ');
    expect(depth('POST /3')).toContain('reaches depth 9 ');
    for (const [path, operation] of Object.entries(operations)) {
      expect(together.filter((finding) => finding.path === `POST ${path}`)).toEqual(lint({ [path]: operation }));
      expect(about(together, `POST ${path}`)).toContain('wide-schema');
      expect(about(together, `POST ${path}`)).not.toContain('missing-request-example');
    }
  });

  it('says of each schema in a cycle what it says of it alone, whatever the walks before it found', () => {
    const lengths = [1, 8, 9];
    const rings = lengths.flatMap((a) => lengths.flatMap((b) => lengths.map((c) => [a, b, c])));
    for (const isDeepFirst of [true, false]) {
      for (const ring of rings) {
        // Each leads to the next one, and to a chain of its own length
        const schemas: any[] = ring.map(() => ({ type: 'object' }));
        schemas.forEach((schema, index) => {
          const [deep, next] = [chain(ring[index]), schemas[(index + 1) % ring.length]];
          schema.properties = isDeepFirst ? { deep, next } : { next, deep };
        });
        const paths = ['/0', '/1', '/2', '/3', '/4'];
        const operations = Object.fromEntries(paths.map((path, index) => [path, { requestBody: json(schemas[index % 3]) }]));

        const together = lint(operations);

        for (const path of paths) {
          expect(together.filter((finding) => finding.path === `POST ${path}`)).toEqual(lint({ [path]: operations[path] }));
        }
      }
    }
  });

  it('measures more schemas than a map can hold', () => {
    const cyclic: any = object({ deep: chain(9) });
    cyclic.properties.again = cyclic;
    const operations = { '/a': { requestBody: json(chain(20)) }, '/b': { requestBody: json(cyclic) } };
    const expected = lint(operations);
    const size = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
    const { set } = Map.prototype;
    // Twelve entries stand for the 2 ** 24 a map can hold
    const isFull = (map: Map<unknown, unknown>) => size.call(map) === 12;
    const spies = [
      jest.spyOn(Map.prototype, 'size', 'get').mockImplementation(function (this: Map<unknown, unknown>) {
        return isFull(this) ? 2 ** 24 : size.call(this);
      }),
      jest.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key, value) {
        if (isFull(this) && !this.has(key)) throw new RangeError('Map maximum size exceeded');
        return set.call(this, key, value);
      }),
    ];
    try {
      expect(lint(operations)).toEqual(expected);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    expect(about(expected, 'POST /b')).toContain('deep-schema');
  });

  describe('up to a limit, where that is not possible', () => {
    /** A response that takes all but about `left` of the twenty million reads a document has, and needs no time */
    const huge = (left = 500) => ({ responses: { 200: json({ type: Array(20_000_100 - left) }) } });
    const deep = {
      parameters: [{ name: 'q', in: 'query' }],
      requestBody: json(chain(9)),
      responses: { 200: json(string) },
    };
    const everything = [
      'deep-schema',
      'missing-description',
      'missing-operation-id',
      'missing-parameter-description',
      'missing-request-example',
    ];
    const withoutSchemas = ['missing-description', 'missing-operation-id'];
    const unread = (count: number, operations: number, first: string) => ({
      severity: 'warning',
      code: 'unread-schemas',
      message:
        `The parameters and schemas of ${count} of ${operations} operations were not checked, ` +
        `as reading them all could take minutes. The first is ${first} (paths are read in alphabetical order).`,
      path: '',
      hint: 'Make large schemas and parameter lists smaller, above all those many operations use, or lint the document in parts.',
    });
    const unreadIn = (findings: ReturnType<typeof lint>) => findings.filter(({ code }) => code === 'unread-schemas');

    it('reports the operations before it in full, and names the first one it could not read', () => {
      const findings = lint({ '/a': deep, '/b': huge(), '/c': deep, '/d': huge(), '/e': deep, '/f': {} });

      expect(unreadIn(findings)).toEqual([unread(3, 6, 'POST /d')]);
      expect(about(findings, 'POST /a').sort()).toEqual(everything);
      expect(about(findings, 'POST /c').sort()).toEqual(everything);
      expect(about(findings, 'POST /e').sort()).toEqual(withoutSchemas);
      // What needs no schema is still reported
      expect(about(findings, 'POST /f').sort()).toEqual([...withoutSchemas, 'missing-success-response']);
    });

    it.each<[string, object]>([
      ['parameters', { parameters: Array.from({ length: 200 }, (_, index) => ({ name: `p${index}`, in: 'query' })) }],
      ['the entries of a list of parameters that are none', { parameters: Array(200).fill({}) }],
      ['the letters of a parameter name', { parameters: [{ name: 'n'.repeat(5000), in: 'query' }] }],
      ['the letters of a parameter location', { parameters: [{ name: 'n', in: 'q'.repeat(5000) }] }],
      ['the schema of a start_at', { parameters: [{ name: 'start_at', in: 'query', schema: { anyOf: Array(1000).fill(string) } }] }],
      ['a schema too large to finish', { requestBody: json({ not: { anyOf: Array(1000).fill(string) } }) }],
      ['a schema too deep to finish', { requestBody: json(chain(1000)) }],
      // Measuring it takes 401 reads of the 600 that are left, and looking for a list as many again
      ['a response that can be a list', { responses: { 200: json({ allOf: Array(400).fill(string) }) } }],
    ])('counts %s', (_label, operation) => {
      expect(unreadIn(lint({ '/a': operation }))).toEqual([]);

      const findings = lint({ '/a': huge(), '/b': operation, '/c': deep });

      expect(unreadIn(findings)).toEqual([unread(2, 3, 'POST /b')]);
      expect(about(findings, 'POST /b')).not.toContain('missing-parameter-description');
      // The next operation has reads of its own, but the message says that no more is read
      expect(about(findings, 'POST /c').sort()).toEqual(withoutSchemas);
    });

    it('reads nothing more past it', () => {
      const timesRead = (before: Record<string, object>): number => {
        let count = 0;
        const read = <T>(value: T): T => {
          count++;
          return value;
        };
        const parameter = { in: 'query', get name() { return read('q'); } };
        // Its children, not only what they hold, as there can be thousands of them
        const schema = { get properties() { return read({}); } };
        const operation = { parameters: [parameter], requestBody: json(schema), responses: { 200: json({ allOf: [schema] }) } };
        lint({ ...before, '/z': operation });
        return count;
      };

      expect(timesRead({ '/a': huge() })).toBeGreaterThan(2);
      expect(timesRead({ '/a': huge(), '/b': huge() })).toBe(0);
    });

    it.each<[string, (list: unknown[]) => object]>([
      ['a schema', (list) => ({ requestBody: json(nested(20, (next) => ({ properties: { next }, allOf: list }))) })],
      ['a schema without properties', (list) => ({ requestBody: json(nested(20, (next) => ({ items: next, prefixItems: list }))) })],
      [
        'the schema of a start_at',
        (list) => ({ parameters: [{ name: 'start_at', in: 'query', schema: nested(20, (next) => ({ allOf: list, oneOf: [next] })) }] }),
      ],
    ])('counts the lists in %s before it keeps them, as many schemas can hold the same one', (_label, make) => {
      let kept = 0;
      const list = Array.from({ length: 400 }, () => string);
      Object.defineProperty(list, 0, { get: () => (kept++, string) });

      const findings = lint({ '/a': huge(), '/b': make(list) });

      expect(unreadIn(findings)).toEqual([unread(1, 2, 'POST /b')]);
      expect(kept).toBe(1);
    });

    it('counts the parameters of a path for each of its operations', () => {
      const parameters = Array.from({ length: 15 }, (_, index) => ({ name: `p${index}`, in: 'query' }));
      const path = { parameters, get: {}, put: {}, post: {} };

      // Each takes about the hundred reads it adds, so what is left after the huge one stays
      const enough = { openapi: '3.1.0', paths: { '/a': { post: huge() }, '/b': path } };
      expect(unreadIn(lintDocument(enough).findings)).toEqual([]);
      const tooMany = { ...path, parameters: Array.from({ length: 100 }, (_, index) => ({ name: `p${index}`, in: 'query' })) };
      const { findings } = lintDocument({ ...enough, paths: { ...enough.paths, '/b': tooMany } });
      expect(unreadIn(findings)).toEqual([unread(3, 4, 'GET /b')]);
    });

    it('does not say that a list has no paging when it could not read the parameters', () => {
      const list = { responses: { 200: json({ type: 'array', items: string }) } };
      const paths = (before: object) => ({ openapi: '3.1.0', paths: { ...before, '/z': { get: list } } });
      const codes = (before: object) => lintDocument(paths(before)).findings.map(({ code }) => code);

      expect(codes({ '/a': { post: huge() } })).toContain('unpaginated-list');
      expect(codes({ '/a': { post: huge() }, '/b': { post: huge() } })).not.toContain('unpaginated-list');
    });

    it('gives each operation reads of its own', () => {
      // About ninety schemas each: together more than the document has left, and each less than it adds
      const operation = () => ({ requestBody: json({ anyOf: Array(90).fill(string) }) });
      const operations = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`/b${index}`, operation()]));

      expect(unreadIn(lint({ '/a': huge(), ...operations }))).toEqual([]);
    });

    it('counts a schema that leads to a cycle for each operation that wraps it in its own', () => {
      const unreadOf = (schemaOf: () => object) => {
        const operations = Array.from({ length: 10 }, (_, index) => [`/b${index}`, { requestBody: json(schemaOf()) }]);
        return unreadIn(lint({ '/a': huge(), ...Object.fromEntries(operations) }));
      };
      const parts = { anyOf: Array(300).fill(string) };
      const cyclic = { ...parts, not: {} };
      cyclic.not = cyclic;

      expect(unreadOf(() => ({ allOf: [parts] }))).toEqual([]);
      expect(unreadOf(() => cyclic)).toEqual([]);
      // Each takes two hundred reads more than it adds
      expect(unreadOf(() => ({ allOf: [cyclic] }))).toEqual([unread(8, 11, 'POST /b2')]);
    });

    describe('for operations that several paths share', () => {
      const lintPaths = (before: Record<string, object>, pathItem: () => object) =>
        lintDocument({
          openapi: '3.2.0',
          paths: {
            ...Object.fromEntries(Object.entries(before).map(([path, operation]) => [path, { post: operation }])),
            ...Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`/z${String(index).padStart(2, '0')}`, pathItem()])),
          },
        }).findings;
      const parameters = Array.from({ length: 10 }, (_, index) => ({ name: `p${index}`, in: 'query' }));

      it.each<[string, (operation: object) => object, string]>([
        ['each path that has one', (get) => ({ get }), 'GET /z11'],
        ['the letters of its method', (link) => ({ additionalOperations: { ['M'.repeat(2500)]: link } }), `${'M'.repeat(64)}... /z03`],
        // Read again for each path, to merge them with those of the path
        ['its parameters', (get) => ({ parameters: [], get: Object.assign(get, { parameters }) }), 'GET /z08'],
      ])('counts %s', (_label, pathItem, first) => {
        // Each operation adds reads, so one of its own for each path is no matter
        expect(unreadIn(lintPaths({ '/a': huge(2000) }, () => pathItem({})))).toEqual([]);

        const shared = {};
        const [finding] = unreadIn(lintPaths({ '/a': huge(2000) }, () => pathItem(shared)));
        expect(finding.message).toContain(`The first is ${first} (`);
      });

      it('lists a map of additional operations once, and past the limit lints it at the first path only', () => {
        let listed = 0;
        let linted = 0;
        const link = { get summary() { linted++; return undefined; } };
        const additionalOperations = { get LINK() { listed++; return link; } };

        lintPaths({}, () => ({ additionalOperations }));
        expect([listed, linted]).toEqual([1, 50]);

        [listed, linted] = [0, 0];
        const findings = lintPaths({ '/a': huge(), '/b': huge() }, () => ({ additionalOperations, get: {} }));
        expect([listed, linted]).toEqual([1, 1]);
        expect(about(findings, 'LINK /z00').sort()).toEqual([...withoutSchemas, 'missing-success-response']);
        expect(about(findings, 'LINK /z01')).toEqual([]);
        expect(about(findings, 'GET /z49').sort()).toEqual([...withoutSchemas, 'missing-success-response']);
        // All are counted
        expect(unreadIn(findings)).toEqual([unread(101, 102, 'POST /b')]);
      });
    });
  });

  describe('and long texts to a certain point', () => {
    const long = 'x'.repeat(20_000);

    it('escapes a path or a name once for all operations that have it', () => {
      const unsafe = '\u202e'.repeat(20);
      const operation = { parameters: [{ name: unsafe, in: 'query' }] };
      const timesEscaped = (operations: number): number => {
        const additionalOperations = Object.fromEntries(Array.from({ length: operations }, (_, index) => [`M${index}`, operation]));
        const replace = jest.spyOn(String.prototype, 'replace');
        try {
          lintDocument({ openapi: '3.2.0', paths: { [`/${unsafe}`]: { additionalOperations } } });
          return replace.mock.contexts.filter((text) => String(text).includes(unsafe)).length;
        } finally {
          replace.mockRestore();
        }
      };

      expect(timesEscaped(1)).toBeGreaterThan(1);
      expect(timesEscaped(50)).toBe(timesEscaped(1));
    });

    it('cuts a path again once it is escaped', () => {
      const [{ path }] = lint({ [`/${'\u202e'.repeat(1024)}`]: {} });

      expect(path.startsWith('POST /\\u202e\\u202e')).toBe(true);
      expect(path.length).toBe('POST '.length + 1024 + '...'.length);
    });

    it('reads a description of up to 10,000 characters, however many blanks it starts with', () => {
      const codes = (summary: string, description = '') =>
        lint({ '/a': { summary, description, operationId: 'a', responses: { 204: {} } } }).map(({ code }) => code);
      const blanks = ' '.repeat(9_980);
      expect(codes(`${blanks}Creates an order for.`)).toEqual([]);
      expect(codes(blanks, 'Creates an order for a customer.')).toEqual([]);
      expect(codes(`${blanks}Creates.`)).toEqual(['vague-description']);
      expect(codes(blanks, blanks)).toEqual(['missing-description']);

      // A longer one says something, and is not read
      const trim = jest.spyOn(String.prototype, 'trim');
      try {
        expect([codes(long), codes('', long), codes(' '.repeat(20_000))]).toEqual([[], [], []]);
        expect(trim.mock.contexts.filter((text) => String(text).length > 10_000)).toEqual([]);
      } finally {
        trim.mockRestore();
      }
    });

    it('compares no names of parameters past the limit', () => {
      const lowerCased = (parameters: object[]): string[] => {
        const toLowerCase = jest.spyOn(String.prototype, 'toLowerCase');
        try {
          lint({ '/a': { parameters } });
          return toLowerCase.mock.contexts.map(String);
        } finally {
          toLowerCase.mockRestore();
        }
      };
      const parameter = { name: long, in: 'query' };

      expect(lowerCased([parameter])).toContain(long);
      // Together their names take more than all reads
      expect(lowerCased(Array(5500).fill(parameter))).not.toContain(long);
    });

    it('compares operationIds of up to 10,000 characters', () => {
      const codes = (operationId: string) => lint({ '/a': { operationId }, '/b': { operationId } }).map(({ code }) => code);

      expect(codes(long.slice(0, 10_000))).toContain('duplicate-operation-id');
      expect(codes(long)).not.toContain('duplicate-operation-id');
      expect(codes(long)).toContain('long-operation-id');
    });

    it('takes a text where a map belongs for an empty one', () => {
      const values = jest.spyOn(Object, 'values');
      try {
        // Its letters 200 to 299 are no responses
        expect(about(lint({ '/a': { responses: long } }), 'POST /a')).toContain('missing-success-response');
        lint({ '/a': { requestBody: { content: long }, responses: { 200: { content: long } } } });
        expect(values.mock.calls.filter(([value]) => typeof value === 'string')).toEqual([]);
      } finally {
        values.mockRestore();
      }
    });
  });
});
