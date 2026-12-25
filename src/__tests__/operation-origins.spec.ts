/** Which operations repeat that of another path, and whether two of them are the same */
import { referenceFollower } from '../base-uri';
import { operationOrigins, valueComparer } from '../operation-origins';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('operationOrigins', () => {
  const originsOf = (root: any, paths: any = root.paths) =>
    operationOrigins(root, paths, referenceFollower(undefined, true));
  const ref = ($ref: string) => ({ $ref });

  it('names the first path a chain of references leads through', () => {
    const originOf = originsOf({
      paths: {
        '/a': ref('#/x/item'),
        '/b': ref('#/paths/~1c'),
        '/c': {
          get: {},
          put: ref('#/paths/~1c/get'),
          additionalOperations: ref('#/paths/~1b/additionalOperations'),
        },
        '/d': { get: ref('#/paths/~1c/get'), put: ref('#/x/item/get'), post: ref('#/paths/~1c/x-operations/read') },
      },
      x: { item: ref('#/paths/~1b') },
    });
    expect(originOf('/a', ['get'])).toEqual({ path: '/b', method: 'get' });
    expect(originOf('/b', ['get'])).toEqual({ path: '/c', method: 'get' });
    expect(originOf('/c', ['get'])).toBeUndefined();
    expect(originOf('/c', ['additionalOperations', 'LINK'])).toEqual({ path: '/b', method: 'LINK' });
    expect(originOf('/d', ['get'])).toEqual({ path: '/c', method: 'get' });
    // A pointer goes on through a reference
    expect(originOf('/d', ['put'])).toEqual({ path: '/b', method: 'get' });
    // In a path item, but not where an operation is
    expect(originOf('/d', ['post'])).toBeUndefined();
    // Another operation of its own path
    expect(originOf('/c', ['put'])).toEqual({ path: '/c', method: 'get' });
    expect(originOf('/nope', ['get'])).toBeUndefined();
  });

  it('reads as an operation only what a path item has as one', () => {
    const originOf = originsOf({
      paths: {
        '/a': {
          get: ref('#/paths/~1b/GET'),
          put: ref('#/paths/~1b/additionalOperations/get'),
          post: ref('#/paths/~1b/servers/0'),
          head: ref('#/paths/~1b'),
        },
        '/b': {},
      },
    });
    for (const method of ['get', 'put', 'post', 'head']) expect(originOf('/a', [method])).toBeUndefined();
  });

  it('ends for references that never do', () => {
    const originOf = originsOf({
      paths: {
        '/self': ref('#/paths/~1self'),
        '/round': ref('#/x/one'),
        '/grows': ref('#/x/deeper'),
        '/away': ref('other.json#/paths/~1self'),
      },
      x: { one: ref('#/x/two'), two: ref('#/x/one'), deeper: ref('#/x/deeper/more') },
    });
    for (const path of ['/self', '/round', '/grows', '/away']) expect(originOf(path, ['get'])).toBeUndefined();
  });

  it('follows each reference once for all paths that share a chain', () => {
    const count = 500;
    const chain = Object.fromEntries(
      Array.from({ length: count }, (_, i) => ['c' + i, ref(i + 1 < count ? `#/x/c${i + 1}` : '#/paths/~1end')]),
    );
    const paths = Object.fromEntries(Array.from({ length: count }, (_, i) => ['/p' + i, ref('#/x/c' + i)]));
    const root = { paths: { ...paths, '/end': { get: {} } }, x: chain };
    const follow = jest.fn(referenceFollower(undefined, true));
    const originOf = operationOrigins(root, root.paths, follow);
    for (const path of Object.keys(paths)) expect(originOf(path, ['get'])).toEqual({ path: '/end', method: 'get' });
    expect(follow).toHaveBeenCalledTimes(2 * count);
  });
});

describe('valueComparer', () => {
  const same = (one: unknown, other: unknown): boolean => valueComparer()(one, other);

  it('compares what values hold', () => {
    const value = { a: [1, { b: null }], c: 'x' };
    expect(same(value, structuredClone(value))).toBe(true);
    expect(same(value, value)).toBe(true);
    expect(same(undefined, value)).toBe(false);
    expect(same(value, undefined)).toBe(false);
    for (const other of [
      { a: [1, { b: 0 }], c: 'x' },
      { a: [1, { b: {} }], c: 'x' },
      { a: [1], c: 'x' },
      { a: { 0: 1, 1: { b: null } }, c: 'x' },
      { a: [1, { d: null }], c: 'x' },
      { a: [1, { b: null }], c: 'y' },
      { a: [1, { b: null }] },
    ]) {
      expect(same(value, other)).toBe(false);
      expect(same(other, value)).toBe(false);
    }
  });

  it('compares values that contain themselves or share their parts', () => {
    const loop = (label: string) => {
      const value: any = { label };
      value.self = { value };
      return value;
    };
    expect(same(loop('a'), loop('a'))).toBe(true);
    expect(same(loop('a'), loop('b'))).toBe(false);

    // 2^60 leaves, were each counted
    const shared = () => Array.from({ length: 60 }).reduce<unknown>((part) => ({ left: part, right: part }), 1);
    expect(same(shared(), shared())).toBe(true);
  });

  it('compares a pair of objects once', () => {
    const isSame = valueComparer();
    let reads = 0;
    const counted = () => new Proxy({ a: 1 }, { ownKeys: (target) => (reads++, Reflect.ownKeys(target)) });
    const [one, two] = [counted(), counted()];
    expect([isSame(one, two), isSame(one, two), isSame(one, { a: 2 })]).toEqual([true, true, false]);
    expect(reads).toBe(3);
  });
});
