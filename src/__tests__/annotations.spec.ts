/**
 * Tests for annotation inference and x-mcp extension family overrides
 */

import {
  inferAnnotationsFromMethod,
  extractExtensionOverrides,
  extractExtensionSettings,
  resolveExtensionEnabled,
} from '../annotations';
import { SchemaError } from '../errors';
import type { HTTPMethod, OperationObject } from '../types';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('inferAnnotationsFromMethod', () => {
  it.each(['get', 'head', 'options', 'trace', 'query'] as HTTPMethod[])(
    'should mark %s as read-only, idempotent, non-destructive',
    (method) => {
      expect(inferAnnotationsFromMethod(method)).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    },
  );

  it.each(['put', 'delete'] as HTTPMethod[])('should mark %s as destructive but idempotent', (method) => {
    expect(inferAnnotationsFromMethod(method)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it.each(['post', 'patch'] as HTTPMethod[])('should mark %s as destructive and non-idempotent', (method) => {
    expect(inferAnnotationsFromMethod(method)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it.each([
    ['GET', 'get'],
    ['Head', 'head'],
    ['QUERY', 'query'],
    ['Query', 'query'],
    ['PUT', 'put'],
    ['Delete', 'delete'],
    ['POST', 'post'],
    ['Patch', 'patch'],
  ] as Array<[HTTPMethod, HTTPMethod]>)('matches the standard method %s in any case', (method, lowercase) => {
    expect(inferAnnotationsFromMethod(method)).toEqual(inferAnnotationsFromMethod(lowercase));
  });

  // an additionalOperations method has unknown semantics: the conservative POST profile
  it.each(['LINK', 'link', 'PURGE', 'Mixed-Case', 'constructor', '__proto__', 'toString'] as HTTPMethod[])(
    'gives the additional method %s the POST profile',
    (method) => {
      expect(inferAnnotationsFromMethod(method)).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      });
    },
  );

  it.each([undefined, null, 42, {}, ''] as unknown as HTTPMethod[])(
    'gives the non-method value %p the POST profile instead of undefined',
    (method) => {
      expect(inferAnnotationsFromMethod(method)).toEqual(inferAnnotationsFromMethod('post'));
    },
  );
});

describe('resolveExtensionEnabled', () => {
  it('reads the object form of x-mcp at the document and path item levels', () => {
    const operation = { responses: {} };

    expect(resolveExtensionEnabled({ 'x-mcp': { enabled: false } }, {}, operation)).toBe(false);
    expect(resolveExtensionEnabled({ 'x-mcp': { enabled: false } }, { 'x-mcp': { enabled: true } }, operation)).toBe(true);
    expect(resolveExtensionEnabled({}, { 'x-mcp': { enabled: false } }, operation)).toBe(false);
  });

  it('reads the boolean form of x-mcp at every level', () => {
    expect(resolveExtensionEnabled({ 'x-mcp': false }, {}, { responses: {} })).toBe(false);
    expect(resolveExtensionEnabled({ 'x-mcp': false }, { 'x-mcp': true }, { responses: {} })).toBe(true);
    expect(resolveExtensionEnabled({ 'x-mcp': true }, {}, { 'x-mcp': false })).toBe(false);
  });

  it('ignores an x-mcp value that is neither a boolean nor an object with a boolean enabled', () => {
    expect(resolveExtensionEnabled({ 'x-mcp': { enabled: 'no' } }, { 'x-mcp': 'off' }, { responses: {} })).toBe(true);
  });
});

describe('extractExtensionOverrides', () => {
  const op = (extensions: Record<string, unknown>): OperationObject =>
    ({ responses: {}, ...extensions }) as unknown as OperationObject;

  it('should return empty overrides for an operation without extensions', () => {
    expect(extractExtensionOverrides(op({}))).toEqual({});
  });

  describe('x-speakeasy-mcp', () => {
    it('should read the members it knows and no other, as many operations may share a large one', () => {
      const extension = { readOnlyHint: true };
      const other = jest.fn(() => 'value');
      Object.defineProperty(extension, 'other', { enumerable: true, get: other });

      expect(extractExtensionOverrides(op({ 'x-speakeasy-mcp': extension })).annotations).toEqual({ readOnlyHint: true });
      expect(other).not.toHaveBeenCalled();
    });

    it('should read disabled, name, title, description, and top-level hints', () => {
      const result = extractExtensionOverrides(
        op({
          'x-speakeasy-mcp': {
            disabled: true,
            name: 'speak_name',
            title: 'Speak Title',
            description: 'Speak description',
            readOnlyHint: true,
            idempotentHint: true,
          },
        }),
      );

      expect(result).toEqual({
        disabled: true,
        name: 'speak_name',
        title: 'Speak Title',
        description: 'Speak description',
        annotations: { readOnlyHint: true, idempotentHint: true },
      });
    });

    it('should not treat the speakeasy title as an annotation title', () => {
      const result = extractExtensionOverrides(
        op({ 'x-speakeasy-mcp': { title: 'Display', readOnlyHint: true } }),
      );

      expect(result.annotations).toEqual({ readOnlyHint: true });
      expect(result.title).toBe('Display');
    });

    it('should ignore wrongly-typed fields', () => {
      const result = extractExtensionOverrides(
        op({ 'x-speakeasy-mcp': { disabled: 'yes', name: 42, readOnlyHint: 'true' } }),
      );

      expect(result).toEqual({});
    });
  });

  describe('x-mcp', () => {
    it('should treat x-mcp: false as disabled', () => {
      expect(extractExtensionOverrides(op({ 'x-mcp': false }))).toEqual({ disabled: true });
    });

    it('should treat x-mcp: true as explicitly enabled', () => {
      expect(extractExtensionOverrides(op({ 'x-mcp': true }))).toEqual({ disabled: false });
    });

    it('should read the object form with enabled, name, title, description, annotations', () => {
      const result = extractExtensionOverrides(
        op({
          'x-mcp': {
            enabled: false,
            name: 'mcp_name',
            title: 'Mcp Title',
            description: 'Mcp description',
            annotations: { destructiveHint: false, title: 'Annotation Title' },
          },
        }),
      );

      expect(result).toEqual({
        disabled: true,
        name: 'mcp_name',
        title: 'Mcp Title',
        description: 'Mcp description',
        annotations: { destructiveHint: false, title: 'Annotation Title' },
      });
    });

    it('should leave disabled undefined when the object form omits enabled', () => {
      const result = extractExtensionOverrides(op({ 'x-mcp': { name: 'named' } }));

      expect(result.disabled).toBeUndefined();
      expect(result.name).toBe('named');
    });
  });

  describe('x-frontmcp', () => {
    it('should read annotations including the title', () => {
      const result = extractExtensionOverrides(
        op({
          'x-frontmcp': {
            annotations: { title: 'Front Title', readOnlyHint: true },
            cache: { ttl: 60 },
          },
        }),
      );

      expect(result).toEqual({
        title: 'Front Title',
        annotations: { title: 'Front Title', readOnlyHint: true },
      });
    });

    it('should ignore x-frontmcp without annotations', () => {
      expect(extractExtensionOverrides(op({ 'x-frontmcp': { cache: { ttl: 60 } } }))).toEqual({});
    });

    it('should ignore annotations with no valid fields', () => {
      expect(extractExtensionOverrides(op({ 'x-frontmcp': { annotations: { title: 42 } } }))).toEqual({});
    });
  });

  describe('precedence', () => {
    it('should let x-mcp override x-speakeasy-mcp field-by-field', () => {
      const result = extractExtensionOverrides(
        op({
          'x-speakeasy-mcp': {
            disabled: true,
            name: 'speak_name',
            description: 'Speak description',
            readOnlyHint: true,
          },
          'x-mcp': { enabled: true, name: 'mcp_name', annotations: { destructiveHint: true } },
        }),
      );

      expect(result.disabled).toBe(false); // x-mcp enabled:true wins
      expect(result.name).toBe('mcp_name'); // x-mcp wins
      expect(result.description).toBe('Speak description'); // untouched by x-mcp
      expect(result.annotations).toEqual({ readOnlyHint: true, destructiveHint: true }); // merged
    });

    it('should let x-frontmcp annotations win over everything', () => {
      const result = extractExtensionOverrides(
        op({
          'x-speakeasy-mcp': { readOnlyHint: true, title: 'Speak' },
          'x-mcp': { annotations: { readOnlyHint: false, idempotentHint: true }, title: 'Mcp' },
          'x-frontmcp': { annotations: { readOnlyHint: true, title: 'Front' } },
        }),
      );

      expect(result.annotations).toEqual({
        readOnlyHint: true, // x-frontmcp wins
        idempotentHint: true, // preserved from x-mcp
        title: 'Front',
      });
      expect(result.title).toBe('Front');
    });
  });
});

describe('meta and icons extension extraction', () => {
  it('reads meta and icons from the x-mcp object form', () => {
    const overrides = extractExtensionOverrides({
      'x-mcp': {
        meta: { 'com.example/a': 1 },
        icons: [{ src: 'https://e.com/i.png', mimeType: 'image/png', sizes: ['48x48'] }],
      },
    } as any);
    expect(overrides.meta).toEqual({ 'com.example/a': 1 });
    expect(overrides.icons).toEqual([{ src: 'https://e.com/i.png', mimeType: 'image/png', sizes: ['48x48'] }]);
  });

  it('reads meta and icons from x-frontmcp even without annotations', () => {
    const overrides = extractExtensionOverrides({
      'x-frontmcp': { meta: { 'com.example/b': 2 }, icons: [{ src: 'https://e.com/f.png' }] },
    } as any);
    expect(overrides.meta).toEqual({ 'com.example/b': 2 });
    expect(overrides.icons).toEqual([{ src: 'https://e.com/f.png' }]);
    expect(overrides.annotations).toBeUndefined();
    expect(overrides.title).toBeUndefined();
  });

  it('merges meta key-by-key and replaces icons wholesale across layers', () => {
    const overrides = extractExtensionOverrides({
      'x-mcp': { meta: { keep: 1, shared: 'mcp' }, icons: [{ src: 'https://e.com/mcp.png' }] },
      'x-frontmcp': { meta: { shared: 'frontmcp' }, icons: [{ src: 'https://e.com/front.png' }] },
    } as any);
    expect(overrides.meta).toEqual({ keep: 1, shared: 'frontmcp' });
    expect(overrides.icons).toEqual([{ src: 'https://e.com/front.png' }]);
  });

  it('ignores malformed meta and icon entries', () => {
    const overrides = extractExtensionOverrides({
      'x-mcp': {
        meta: ['not', 'an', 'object'],
        icons: [
          'not-an-object',
          { mimeType: 'image/png' },
          { src: '' },
          { src: 'https://e.com/ok.png', mimeType: 42, sizes: ['48x48', 7] },
          ['array'],
        ],
      },
    } as any);
    expect(overrides.meta).toBeUndefined();
    expect(overrides.icons).toEqual([{ src: 'https://e.com/ok.png' }]);
  });

  it('rejects icon sources outside the https/data scheme contract', () => {
    const overrides = extractExtensionOverrides({
      'x-mcp': {
        icons: [
          { src: 'javascript:alert(1)' },
          { src: 'http://e.com/insecure.png' },
          { src: 'file:///etc/icon.png' },
          { src: 'DATA:image/png;base64,AAAA' },
          { src: 'https://e.com/ok.png' },
        ],
      },
    } as any);
    expect(overrides.icons).toEqual([{ src: 'DATA:image/png;base64,AAAA' }, { src: 'https://e.com/ok.png' }]);
  });

  it('copies icon sizes instead of aliasing the extension array', () => {
    const sizes = ['48x48'];
    const overrides = extractExtensionOverrides({ 'x-mcp': { icons: [{ src: 'https://e.com/i.png', sizes }] } } as any);
    expect(overrides.icons![0].sizes).toEqual(['48x48']);
    expect(overrides.icons![0].sizes).not.toBe(sizes);
  });

  it('strips pollution-gadget keys from meta recursively', () => {
    const raw = JSON.parse('{"real": 1, "__proto__": {"polluted": true}, "constructor": {"x": 1}, "nested": {"prototype": 2, "keep": {"__proto__": 3, "ok": 4}}}');
    const overrides = extractExtensionOverrides({ 'x-mcp': { meta: raw } } as any);
    const meta = overrides.meta!;
    expect(Object.keys(meta)).toEqual(['real', 'nested']);
    expect(Object.getOwnPropertyNames(meta)).not.toContain('__proto__');
    expect(meta['nested']).toEqual({ keep: { ok: 4 } });
    expect(Object.getOwnPropertyNames((meta['nested'] as any).keep)).not.toContain('__proto__');
    expect(({} as any).polluted).toBeUndefined();
  });

  it('cleanses meta arrays and scalars in place', () => {
    // JSON.parse creates __proto__ as a real own key (an object literal would
    // invoke the prototype setter instead and never produce an own property)
    const meta = JSON.parse('{"list": [1, {"__proto__": {"polluted": true}, "a": 2}, "x"]}');
    const overrides = extractExtensionOverrides({ 'x-mcp': { meta } } as any);
    expect(overrides.meta).toEqual({ list: [1, { a: 2 }, 'x'] });
    expect(Object.getOwnPropertyNames((overrides.meta!['list'] as any[])[1])).toEqual(['a']);
  });

  it('returns undefined icons when nothing well-formed remains', () => {
    const overrides = extractExtensionOverrides({ 'x-mcp': { icons: [{ bad: true }] } } as any);
    expect(overrides.icons).toBeUndefined();
  });

  it('does not read meta or icons from x-speakeasy-mcp', () => {
    const overrides = extractExtensionOverrides({
      'x-speakeasy-mcp': { meta: { 'com.example/x': 1 }, icons: [{ src: 'https://e.com/s.png' }] },
    } as any);
    expect(overrides.meta).toBeUndefined();
    expect(overrides.icons).toBeUndefined();
  });

  it('still promotes x-frontmcp annotations.title alongside meta', () => {
    const overrides = extractExtensionOverrides({
      'x-frontmcp': { annotations: { title: 'Nice', readOnlyHint: true }, meta: { m: 1 } },
    } as any);
    expect(overrides.title).toBe('Nice');
    expect(overrides.annotations).toEqual({ title: 'Nice', readOnlyHint: true });
    expect(overrides.meta).toEqual({ m: 1 });
  });
});

describe('meta extension values of any shape (issue #50)', () => {
  /** A value nested `levels` objects and arrays deep */
  const nested = (levels: number): unknown => {
    let value: unknown = { leaf: true };
    for (let i = 1; i < levels; i++) value = i % 2 === 0 ? { next: value } : [value];
    return value;
  };
  /** A value whose two branches share one child per level: copied per occurrence, 2^(levels + 1) - 1 containers */
  const shared = (levels: number): unknown => {
    let value: unknown = { leaf: true };
    for (let i = 0; i < levels; i++) value = { left: value, right: value };
    return value;
  };

  it('rebuilds meta nested 1000 levels deep and fails past that, at any depth', () => {
    // The meta object is the first level
    const overrides = extractExtensionOverrides({ 'x-mcp': { meta: { 'acme/deep': nested(999) } } } as any);
    expect(JSON.stringify(overrides.meta)).toBe(JSON.stringify({ 'acme/deep': nested(999) }));

    for (const levels of [1000, 20000]) {
      expect(() => extractExtensionOverrides({ 'x-mcp': { meta: { 'acme/deep': nested(levels) } } } as any)).toThrow(
        new SchemaError('Extension meta (x-mcp/x-frontmcp) is nested more than 1000 levels deep.'),
      );
    }
  });

  it('counts every copied value of x-mcp and x-frontmcp meta against maxMetaNodes', () => {
    // x-mcp: the meta object, `a`, `b`, and its two numbers; x-frontmcp: the meta object and `c`
    const operation = {
      'x-mcp': { meta: { a: { b: [1, 2] } } },
      'x-frontmcp': { meta: { c: {} } },
    } as any;

    expect(extractExtensionOverrides(operation, { maxMetaNodes: 7 }).meta).toEqual({ a: { b: [1, 2] }, c: {} });
    expect(() => extractExtensionOverrides(operation, { maxMetaNodes: 6 })).toThrow(
      'Extension meta exceeds the node budget of 6 (maxSchemaNodes)',
    );
  });

  it('stops a shared value copied per occurrence at the default budget, unless the budget is disabled', () => {
    expect(() => extractExtensionOverrides({ 'x-mcp': { meta: { tree: shared(40) } } } as any)).toThrow(
      new SchemaError(
        'Extension meta exceeds the node budget of 25000 (maxSchemaNodes): with its $refs resolved, the ' +
          'x-mcp/x-frontmcp meta expands into more nodes than allowed. Remove the references or raise maxSchemaNodes.',
      ),
    );

    const meta = extractExtensionOverrides({ 'x-mcp': { meta: { tree: shared(16) } } } as any, {
      maxMetaNodes: Infinity,
    }).meta as any;
    expect(meta.tree.left).not.toBe(meta.tree.right);
    expect(JSON.stringify(meta.tree.left)).toBe(JSON.stringify(meta.tree.right));
  });

  it('reads settings for operation filters without copying meta or icons', () => {
    const operation = {
      'x-mcp': { enabled: false, annotations: { readOnlyHint: true }, meta: { tree: shared(40) } },
      'x-frontmcp': { icons: [{ src: 'https://e.com/i.png' }] },
    } as any;

    expect(extractExtensionSettings(operation)).toEqual({ disabled: true, annotations: { readOnlyHint: true } });
  });

  it('drops a reference back to an ancestor but copies a value shared by two paths into both', () => {
    const value = { kind: 'shared' };
    const tree: any = { left: value, right: value };
    tree.self = tree;

    const overrides = extractExtensionOverrides({ 'x-mcp': { meta: { 'acme/tree': tree } } } as any);

    expect(overrides.meta).toEqual({
      'acme/tree': { left: { kind: 'shared' }, right: { kind: 'shared' }, self: undefined },
    });
    expect(Object.keys(overrides.meta!['acme/tree'] as object)).toEqual(['left', 'right', 'self']);
  });
});
