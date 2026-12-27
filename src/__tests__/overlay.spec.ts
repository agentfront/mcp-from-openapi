/**
 * Tests for OpenAPI Overlay 1.0 application and its JSONPath subset
 */

import { MAX_OVERLAY_VALUES, applyOverlay } from '../overlay';
import type { OverlayDocument } from '../overlay';
import { OverlayError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';

/* eslint-disable @typescript-eslint/no-explicit-any */

const overlayWith = (actions: OverlayDocument['actions']): OverlayDocument => ({
  overlay: '1.0.0',
  info: { title: 'Test overlay', version: '1.0.0' },
  actions,
});

const baseDoc = (): any => ({
  openapi: '3.0.0',
  info: { title: 'Base API', version: '1.0.0' },
  tags: [{ name: 'users' }],
  paths: {
    '/users': {
      get: {
        operationId: 'listUsers',
        description: 'Human docs.',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer' } },
          { name: 'X-Trace', in: 'header', schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'OK' } },
      },
      post: {
        operationId: 'createUser',
        responses: { '201': { description: 'Created' } },
      },
    },
    '/users/{id}': {
      get: {
        operationId: 'getUser',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'OK' } },
      },
    },
  },
});

describe('applyOverlay', () => {
  it('deep-merges object updates and never mutates the input', () => {
    const doc = baseDoc();
    const result = applyOverlay(
      doc,
      overlayWith([{ target: '$.info', update: { title: 'Curated API', 'x-internal': true } }]),
    ) as any;

    expect(result.info).toEqual({ title: 'Curated API', version: '1.0.0', 'x-internal': true });
    expect(doc.info.title).toBe('Base API'); // input untouched
  });

  it('appends to array targets', () => {
    const result = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$.tags', update: { name: 'admin' } }]),
    ) as any;

    expect(result.tags).toEqual([{ name: 'users' }, { name: 'admin' }]);
  });

  it('replaces primitive targets via their parent', () => {
    const result = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$.info.title', update: 'Renamed' }]),
    ) as any;

    expect(result.info.title).toBe('Renamed');
  });

  it('removes object properties and splices array elements preserving order', () => {
    const result = applyOverlay(
      baseDoc(),
      overlayWith([
        { target: "$.paths['/users'].post", remove: true },
        { target: "$.paths['/users'].get.parameters[0]", remove: true },
      ]),
    ) as any;

    expect(result.paths['/users'].post).toBeUndefined();
    expect(result.paths['/users'].get.parameters.map((p: any) => p.name)).toEqual(['X-Trace']);
  });

  it('supports bracket-quoted names with special characters', () => {
    const result = applyOverlay(
      baseDoc(),
      overlayWith([{ target: "$.paths['/users/{id}'].get", update: { 'x-mcp': { name: 'user_get' } } }]),
    ) as any;

    expect(result.paths['/users/{id}'].get['x-mcp']).toEqual({ name: 'user_get' });
  });

  it('applies wildcard segments over object values', () => {
    const result = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$.paths.*.get', update: { 'x-audited': true } }]),
    ) as any;

    expect(result.paths['/users'].get['x-audited']).toBe(true);
    expect(result.paths['/users/{id}'].get['x-audited']).toBe(true);
    expect(result.paths['/users'].post['x-audited']).toBeUndefined();
  });

  it('filters array members by equality, inequality, and existence', () => {
    const eq = applyOverlay(
      baseDoc(),
      overlayWith([
        { target: "$.paths['/users'].get.parameters[?(@.name == 'limit')]", update: { description: 'Page size.' } },
      ]),
    ) as any;
    expect(eq.paths['/users'].get.parameters[0].description).toBe('Page size.');
    expect(eq.paths['/users'].get.parameters[1].description).toBeUndefined();

    const neq = applyOverlay(
      baseDoc(),
      overlayWith([{ target: "$.paths['/users'].get.parameters[?(@.in != 'query')]", remove: true }]),
    ) as any;
    expect(neq.paths['/users'].get.parameters.map((p: any) => p.name)).toEqual(['limit']);

    const exists = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$.paths.*[?(@.operationId)]', update: { 'x-known': true } }]),
    ) as any;
    expect(exists.paths['/users'].get['x-known']).toBe(true);
    expect(exists.paths['/users'].post['x-known']).toBe(true);
  });

  it('supports numeric and boolean filter literals and negative indices', () => {
    const doc: any = { items: [{ rank: 1, keep: true }, { rank: 2, keep: false }] };

    const num = applyOverlay(doc, overlayWith([{ target: '$.items[?(@.rank == 2)]', update: { hit: true } }])) as any;
    expect(num.items[1].hit).toBe(true);

    const bool = applyOverlay(doc, overlayWith([{ target: '$.items[?(@.keep == true)]', update: { hit: true } }])) as any;
    expect(bool.items[0].hit).toBe(true);

    const neg = applyOverlay(doc, overlayWith([{ target: '$.items[-1]', update: { last: true } }])) as any;
    expect(neg.items[1].last).toBe(true);
  });

  it('supports recursive descent with names and filters', () => {
    const named = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$..parameters[?(@.in == "header")]', remove: true }]),
    ) as any;
    expect(named.paths['/users'].get.parameters.map((p: any) => p.name)).toEqual(['limit']);
    expect(named.paths['/users/{id}'].get.parameters).toHaveLength(1);

    const deep = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$..operationId', update: 'renamed' }]),
    ) as any;
    expect(deep.paths['/users'].get.operationId).toBe('renamed');
    expect(deep.paths['/users/{id}'].get.operationId).toBe('renamed');
  });

  it('ignores targets that match nothing and applies actions in order', () => {
    const result = applyOverlay(
      baseDoc(),
      overlayWith([
        { target: '$.paths["/missing"].get', update: { ignored: true } },
        { target: '$.info', update: { title: 'First' } },
        { target: '$.info', update: { title: 'Second' } },
      ]),
    ) as any;

    expect(result.info.title).toBe('Second');
  });

  it('handles quoted brackets inside names and out-of-range indices', () => {
    const doc: any = { 'weird]name': { value: 1 }, list: [1] };

    const quoted = applyOverlay(doc, overlayWith([{ target: "$['weird]name']", update: { value: 2 } }])) as any;
    expect(quoted['weird]name'].value).toBe(2);

    const oob = applyOverlay(doc, overlayWith([{ target: '$.list[5]', update: 9 }])) as any;
    expect(oob.list).toEqual([1]);
  });

  it('supports bracket wildcards and wildcards over arrays', () => {
    const bracket = applyOverlay(
      baseDoc(),
      overlayWith([{ target: "$.paths[*].get", update: { 'x-b': true } }]),
    ) as any;
    expect(bracket.paths['/users'].get['x-b']).toBe(true);

    const arrayWild = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$.tags[*]', update: { seen: true } }]),
    ) as any;
    expect(arrayWild.tags[0].seen).toBe(true);
  });

  it('supports bracket-quoted filter fields', () => {
    const single = applyOverlay(
      baseDoc(),
      overlayWith([{ target: "$.paths['/users'].get.parameters[?(@['name'] == 'limit')]", update: { hit: 1 } }]),
    ) as any;
    expect(single.paths['/users'].get.parameters[0].hit).toBe(1);

    const double = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$.paths[\'/users\'].get.parameters[?(@["in"] == "header")]', update: { hit: 2 } }]),
    ) as any;
    expect(double.paths['/users'].get.parameters[1].hit).toBe(2);
  });

  it('filters skip primitive nodes and non-object members', () => {
    // primitive target node: no members, no matches, no throw
    const primitive = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$.info.title[?(@.x)]', update: { ignored: true } }]),
    ) as any;
    expect(primitive.info.title).toBe('Base API');

    // operation members include a parameters ARRAY and primitive strings —
    // both are skipped by the filter, and no member here carries .description
    const mixed = applyOverlay(
      baseDoc(),
      overlayWith([{ target: "$.paths['/users'].get[?(@.description)]", update: { hit: true } }]),
    ) as any;
    expect(JSON.stringify(mixed)).not.toContain('"hit"');

    // an object member that DOES carry the field matches
    const objectMember = applyOverlay(
      baseDoc(),
      overlayWith([{ target: "$.paths['/users'].get.responses[?(@.description)]", update: { hit: true } }]),
    ) as any;
    expect(objectMember.paths['/users'].get.responses['200'].hit).toBe(true);
  });

  it('recursively deep-merges nested update objects', () => {
    const result = applyOverlay(
      baseDoc(),
      overlayWith([
        {
          target: "$.paths['/users'].get",
          update: { responses: { '200': { description: 'Updated OK' }, '404': { description: 'Missing' } } },
        },
      ]),
    ) as any;
    const responses = result.paths['/users'].get.responses;

    expect(responses['200'].description).toBe('Updated OK');
    expect(responses['404'].description).toBe('Missing');
  });

  it('removes multiple elements of one array highest-index first', () => {
    const doc: any = {
      params: [
        { name: 'a', in: 'header' },
        { name: 'b', in: 'query' },
        { name: 'c', in: 'header' },
      ],
    };
    const result = applyOverlay(
      doc,
      overlayWith([{ target: "$.params[?(@.in == 'header')]", remove: true }]),
    ) as any;

    expect(result.params).toEqual([{ name: 'b', in: 'query' }]);
  });

  it('removes multiple object properties in one action', () => {
    const result = applyOverlay(
      baseDoc(),
      overlayWith([{ target: '$.paths.*[?(@.operationId)]', remove: true }]),
    ) as any;

    expect(result.paths['/users']).toEqual({});
    expect(result.paths['/users/{id}']).toEqual({});
  });

  it('applies updates exactly once through overlapping recursive scopes', () => {
    const doc: any = { a: { a: { b: [1] } } };
    const result = applyOverlay(doc, overlayWith([{ target: '$..a..b', update: 99 }])) as any;

    expect(result.a.a.b).toEqual([1, 99]); // appended ONCE, not per matching scope
  });

  it('removes exactly the targeted element through overlapping recursive scopes', () => {
    const doc: any = { a: { a: { b: [{ x: 1 }, { x: 2 }] } } };
    const result = applyOverlay(doc, overlayWith([{ target: '$..a..b[0]', remove: true }])) as any;

    expect(result.a.a.b).toEqual([{ x: 2 }]); // only index 0, not both
  });

  it('splices multi-element removals per parent array, highest index first', () => {
    const doc: any = {
      keep: { kill: true },
      arr: [{ kill: true }, { safe: 1 }, { kill: true }, { safe: 2 }, { kill: true }],
      other: [{ safe: 3 }, { kill: true }],
    };
    const result = applyOverlay(doc, overlayWith([{ target: '$..[?(@.kill)]', remove: true }])) as any;

    expect(result.keep).toBeUndefined();
    expect(result.arr).toEqual([{ safe: 1 }, { safe: 2 }]);
    expect(result.other).toEqual([{ safe: 3 }]);
  });

  it('never matches or merges prototype-reaching keys', () => {
    const doc: any = { safe: { value: 1 } };

    // targeting __proto__ matches nothing
    const targeted = applyOverlay(doc, overlayWith([{ target: "$['__proto__']", update: { polluted: true } }])) as any;
    expect(({} as any).polluted).toBeUndefined();
    expect(targeted.safe.value).toBe(1);

    // nor do constructor/prototype, even as the document's own keys
    const ownKeys = applyOverlay(
      JSON.parse('{"constructor": {"v": 1}, "prototype": {"v": 2}}'),
      overlayWith([
        { target: '$.constructor', update: { hit: true } },
        { target: "$['prototype']", update: { hit: true } },
      ]),
    );
    expect(JSON.stringify(ownKeys)).toBe('{"constructor":{"v":1},"prototype":{"v":2}}');

    // update payloads carrying __proto__/constructor are skipped
    const merged = applyOverlay(
      doc,
      overlayWith([
        { target: '$.safe', update: JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"bad": 1}, "ok": 2}') },
      ]),
    ) as any;
    expect(({} as any).polluted).toBeUndefined();
    expect(merged.safe.ok).toBe(2);
    expect(Object.prototype.hasOwnProperty.call(merged.safe, '__proto__')).toBe(false);
  });

  it('does not match inherited object properties as children', () => {
    const result = applyOverlay(
      { safe: { value: 1 } } as any,
      overlayWith([{ target: '$.safe.toString', update: { hijacked: true } }]),
    ) as any;

    expect(result.safe.toString).toBe(Object.prototype.toString); // untouched, unmatched
  });

  describe('errors', () => {
    it.each([
      ['missing actions', { overlay: '1.0.0' } as any, /actions array/],
      ['action without target', overlayWith([{ update: 1 } as any]), /string target/],
      ['action without update or remove', overlayWith([{ target: '$.info' } as any]), /update.*remove/],
      ['path not starting with $', overlayWith([{ target: 'info', update: {} }]), /starting with '\$'/],
      ['bad dot segment', overlayWith([{ target: '$.info..', update: {} }]), /Invalid JSONPath/],
      ['dot followed by invalid name', overlayWith([{ target: '$.1bad', update: {} }]), /Invalid JSONPath segment after/],
      ['unterminated bracket', overlayWith([{ target: "$['unclosed", update: {} }]), /Unterminated/],
      ['unsupported selector', overlayWith([{ target: '$[1:3]', update: {} }]), /Unsupported JSONPath selector/],
      ['unsupported filter', overlayWith([{ target: '$.items[?(@.a > 1)]', update: {} }]), /Unsupported filter/],
      ['unsupported filter literal', overlayWith([{ target: '$.items[?(@.a == foo)]', update: {} }]), /filter literal/],
    ])('rejects %s', (_label, overlay, message) => {
      expect(() => applyOverlay(baseDoc(), overlay)).toThrow(OverlayError);
      expect(() => applyOverlay(baseDoc(), overlay)).toThrow(message);
    });

    it('rejects removing or scalar-replacing the document root', () => {
      expect(() => applyOverlay(baseDoc(), overlayWith([{ target: '$', remove: true }]))).toThrow(/document root/);
      expect(() => applyOverlay(baseDoc(), overlayWith([{ target: '$', update: 42 }]))).toThrow(/document root/);
    });

    it('refuses an update that cannot be copied, once something would receive it', () => {
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      let shared: object = {};
      for (let level = 0; level < 40; level++) shared = { a: shared, b: shared };

      for (const [update, why] of [
        [cyclic, 'it holds a cycle, a value JSON cannot hold, or nesting too deep'],
        [shared, 'its shared objects expand to more than 500000 values'],
      ] as const) {
        const failing = () => applyOverlay(baseDoc(), overlayWith([{ target: '$.x', update }, { target: '$.info', update }]));
        expect(failing).toThrow(OverlayError);
        expect(failing).toThrow(`The update of overlay action #1 cannot be copied to apply the overlay: ${why}`);
        expect(() => applyOverlay(baseDoc(), overlayWith([{ target: '$.x', update }]))).not.toThrow();
      }
      expect(() => applyOverlay({ shared }, overlayWith([]))).toThrow(
        'The document cannot be copied to apply the overlay: its shared objects expand to more than 5000000 values',
      );
    });

    it('refuses an update that repeats texts to more characters than the limit', () => {
      const update = Array.from({ length: 101 }, () => 't'.repeat(2_500_001));
      expect(() => applyOverlay(baseDoc(), overlayWith([{ target: '$.info', update }]))).toThrow(
        expect.objectContaining({
          message:
            'The update of overlay action #0 cannot be copied to apply the overlay: its texts are repeated to more than 250000000 characters',
          context: { maxRepeatedCharacters: 250_000_000 },
        }),
      );
    });

    it('takes a dereferenced document, where each use of a component is the same object', async () => {
      const properties = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`p${i}`, { type: 'string' }]));
      const content = { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } };
      const generator = await OpenAPIToolGenerator.fromJSON({
        openapi: '3.0.3',
        info: { title: 't', version: '1' },
        paths: Object.fromEntries(
          Array.from({ length: 1_500 }, (_, i) => [`/${i}`, { get: { responses: { 200: { description: 'ok', content } } } }]),
        ),
        components: { schemas: { Order: { type: 'object', properties } } },
      });
      await generator.initialize();

      const update = { description: 'Orders' };
      const patched = applyOverlay(generator.getDocument(), overlayWith([{ target: '$.info', update }]));
      expect(patched.info).toMatchObject(update);
      expect(Object.keys(patched.paths ?? {})).toHaveLength(1_500);
    });

    it('merges an update of any depth JSON can hold', () => {
      const nested = (levels: number, end: string) =>
        JSON.parse(`${'{"a":'.repeat(levels)}{"${end}":1}${'}'.repeat(levels)}`) as Record<string, unknown>;
      let merged: unknown = applyOverlay(nested(3_000, 'b'), overlayWith([{ target: '$', update: nested(3_000, 'c') }]));
      for (let level = 0; level < 3_000; level++) merged = (merged as { a: unknown }).a;
      expect(merged).toEqual({ b: 1, c: 1 });
    });

    it('refuses a few actions that would each double what the one before added', () => {
      const update = { b: { 'x-a': {} }, c: { 'x-a': {} } };
      const doubling = (actions: number) =>
        applyOverlay({ 'x-a': {} }, overlayWith(Array.from({ length: actions }, () => ({ target: '$..x-a', update }))));

      expect(JSON.stringify(doubling(3)).match(/x-a/g)).toHaveLength(15);
      expect(() => doubling(40)).toThrow(
        new OverlayError(
          'The updates of the overlay add more than 2000000 values to the document, up to action #17 with 262143 targets',
        ),
      );
    });

    it('counts the copy of each target, and its text', () => {
      const paths = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`/${index}`, {}]));
      const withUpdate = (update: unknown) => () => applyOverlay({ paths }, overlayWith([{ target: '$.paths.*', update }]));
      const perTarget = MAX_OVERLAY_VALUES / 1000;

      // a list of n values is n + 1 of them, and 100 characters of text count as one more
      const list = (text: string) => [...Array(perTarget - 3).fill(0), text];
      expect(withUpdate(list('x'.repeat(100)))).not.toThrow();
      expect(withUpdate(list('x'.repeat(101)))).toThrow(OverlayError);
      expect(withUpdate([...list(''), 0, 0])).toThrow(OverlayError);
    });
  });
});

describe('overlays LoadOption', () => {
  it('applies overlays before validation and generation, exactly once', async () => {
    const invalidDoc: any = {
      openapi: '3.0.0',
      info: { title: 'No version' }, // missing info.version -> invalid
      paths: {
        '/a': { get: { operationId: 'getA', responses: { '200': { description: 'OK' } } } },
      },
    };
    const overlay = overlayWith([
      { target: '$.info', update: { version: '9.9.9' } },
      { target: "$.paths['/a'].get", update: { description: 'Agent-tuned description.' } },
    ]);

    const generator = await OpenAPIToolGenerator.fromJSON(invalidDoc, { overlays: overlay });
    const tools = await generator.generateTools();
    expect(tools[0].description).toBe('Agent-tuned description.');

    // second generation: overlay is NOT re-applied (idempotent load)
    const again = await generator.generateTools();
    expect(again[0].description).toBe('Agent-tuned description.');
  });

  it('applies overlays exactly once even with append semantics', async () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      tags: [{ name: 'base' }],
      paths: { '/a': { get: { operationId: 'getA', responses: { '200': { description: 'OK' } } } } },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(doc, {
      overlays: overlayWith([{ target: '$.tags', update: { name: 'appended' } }]),
    });

    await generator.generateTools();
    await generator.generateTools(); // a re-applied overlay would append AGAIN

    expect((generator.getDocument() as any).tags).toEqual([{ name: 'base' }, { name: 'appended' }]);
  });

  it('preserves OverlayError identity through fromYAML', async () => {
    const { OpenAPIToolGenerator: Gen } = await import('../generator');
    await expect(
      Gen.fromYAML('openapi: 3.0.0', { overlays: { overlay: '1.0.0' } as any }),
    ).rejects.toBeInstanceOf(OverlayError);
  });

  it('applies multiple overlays in order', async () => {
    const doc: any = {
      openapi: '3.0.0',
      info: { title: 'T', version: '1' },
      paths: { '/a': { get: { operationId: 'getA', responses: { '200': { description: 'OK' } } } } },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(doc, {
      overlays: [
        overlayWith([{ target: "$.paths['/a'].get", update: { summary: 'First' } }]),
        overlayWith([{ target: "$.paths['/a'].get", update: { summary: 'Second' } }]),
      ],
    });
    const tool = await generator.generateTool('/a', 'get');

    expect(tool.title).toBe('Second');
  });
});

describe('overlay actions that match nothing', () => {
  const load = (overlays: OverlayDocument | OverlayDocument[]) =>
    OpenAPIToolGenerator.fromJSON(baseDoc(), { overlays });
  const messages = (generator: OpenAPIToolGenerator): string[] =>
    generator
      .getDiagnostics()
      .filter((diagnostic) => diagnostic.code === 'OVERLAY_TARGET_UNMATCHED')
      .map((diagnostic) => diagnostic.message);

  it.each([
    ['remove', { remove: true }],
    ['update', { update: { description: 'Agent-tuned.' } }],
  ])('reports a %s whose path is not in the document, and applies the other actions', async (_kind, change) => {
    const generator = await load(
      overlayWith([
        { target: "$.paths['/users'].post", ...change },
        { target: "$.paths['/user'].get", ...change },
      ]),
    );

    // There at load, before anything else ran
    const expected = {
      severity: 'warning',
      code: 'OVERLAY_TARGET_UNMATCHED',
      message:
        `Overlay #0 ("Test overlay"), action #1: the target "$.paths['/user'].get" matches nothing, ` +
        'so the action changes nothing',
    };
    expect(generator.getDiagnostics()).toEqual([expected]);

    // The action still succeeds: the document is valid and makes its tools
    expect(await generator.validate()).toMatchObject({ valid: true });
    const tools = await generator.generateTools();
    expect(tools.map((tool) => tool.name)).toContain('listUsers');
    expect(messages(generator)).toEqual([expected.message]);
  });

  it('names each action by its overlay and its place, also when two have the same target', async () => {
    const missing = { target: "$.paths['/gone']", remove: true };
    const untitled: OverlayDocument = {
      overlay: '1.0.0',
      actions: [missing, { target: '$.info', update: {} }, missing],
    };
    // An overlay is often parsed from a file: a title that is no string is not quoted
    const badTitle = { ...overlayWith([missing]), info: { title: 7 } } as any;
    const target = `the target "$.paths['/gone']" matches nothing, so the action changes nothing`;

    expect(messages(await load([overlayWith([missing]), untitled, badTitle]))).toEqual([
      `Overlay #0 ("Test overlay"), action #0: ${target}`,
      `Overlay #1, action #0: ${target}`,
      `Overlay #1, action #2: ${target}`,
      `Overlay #2, action #0: ${target}`,
    ]);
  });

  it('judges each action against the document as the actions before it left it', async () => {
    const remove = { target: "$.paths['/users']", remove: true };
    const update = { target: "$.paths['/users'].get", update: { summary: 'List' } };
    const at = (overlay: number, action: number, target: string) =>
      `Overlay #${overlay} ("Test overlay"), action #${action}: the target "${target}" matches nothing, so the action changes nothing`;

    // Removed by an earlier action, of the same overlay or of one before it
    expect(messages(await load(overlayWith([remove, update])))).toEqual([at(0, 1, update.target)]);
    expect(messages(await load([overlayWith([remove]), overlayWith([update])]))).toEqual([at(1, 0, update.target)]);
    // In the other order both match
    expect(messages(await load(overlayWith([update, remove])))).toEqual([]);
    // Added by an earlier action
    const add = { target: '$.paths', update: { '/new': { get: { responses: { 200: { description: 'OK' } } } } } };
    expect(
      messages(await load(overlayWith([add, { target: "$.paths['/new'].get", update: { summary: 'New' } }]))),
    ).toEqual([]);
  });

  it('says nothing about an action that matches, whatever the update changes', async () => {
    const generator = await load(
      overlayWith([
        { target: '$', update: {} },
        { target: '$.info.title', update: 'Base API' },
        { target: "$..parameters[?(@.name == 'X-Trace')]", remove: true },
      ]),
    );
    expect(generator.getDiagnostics()).toEqual([]);
  });

  it('reports a filter and a wildcard that select nothing', async () => {
    const targets = ["$..parameters[?(@.name == 'offset')]", '$.info.title.*', '$.tags[4]'];
    const generator = await load(overlayWith(targets.map((target) => ({ target, remove: true }))));
    expect(messages(generator)).toHaveLength(3);
    targets.forEach((target, index) =>
      expect(messages(generator)[index]).toContain(`action #${index}: the target "${target}"`),
    );
  });

  it('cuts and escapes the text of the overlay', async () => {
    const [message] = messages(
      await load({
        ...overlayWith([{ target: `$['${'a'.repeat(300)}']`, remove: true }]),
        info: { title: 'Two\nlines' },
      }),
    );
    expect(message).toBe(
      `Overlay #0 ("Two\\nlines"), action #0: the target "$['${'a'.repeat(253)}..." matches nothing, so the action changes nothing`,
    );
  });

  it('does not point into either document of a Swagger 2.0 description', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      { swagger: '2.0', info: { title: 'T', version: '1' }, host: 'api.example.com', paths: {} },
      { overlays: overlayWith([{ target: '$.servers', remove: true }]) },
    );
    const [diagnostic] = generator.getDiagnostics();
    expect(Object.keys(diagnostic)).toEqual(['severity', 'code', 'message']);
  });
});
