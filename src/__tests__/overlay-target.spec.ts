import { OverlayError } from '../errors';
import { applyOverlay, applyOverlayActions, type OverlayAction } from '../overlay';
import { TargetSearch, parseTarget } from '../overlay-target';

type Values = Record<string, unknown>;

/** The keys that lead to each place `target` names */
const found = (document: object, target: string, maxLooks = 1_000): unknown[] =>
  new TargetSearch(document, maxLooks).find(parseTarget(target)).map(({ key, value }) => [key, value]);

const apply = (document: object, ...actions: OverlayAction[]): Values =>
  applyOverlay(document, { overlay: '1.0.0', actions }) as Values;

const byId = (id: string, path = '$.*') => `${path}[?(@.id == '${id}')]`;

describe('targets of an overlay', () => {
  it('compares with a value that has spaces around it', () => {
    const document = { list: [{ n: 1 }, { n: 2 }, { s: ' a ' }] };
    expect(found(document, '$.list[?(@.n==2)]')).toEqual([[1, { n: 2 }]]);
    expect(found(document, '$.list[?( @.n   ==   2 )]')).toEqual([[1, { n: 2 }]]);
    expect(found(document, "$.list[?(@['s'] == ' a ')]")).toEqual([[2, { s: ' a ' }]]);
    expect(found(document, '$.list[?(@.n   )]')).toHaveLength(2);
  });

  it.each([
    ['$.list[?(@.n ==)]', "Unsupported filter expression '?(@.n ==)' in '$.list[?(@.n ==)]'"],
    ['$.list[?(@.n < 2)]', "Unsupported filter expression '?(@.n < 2)' in '$.list[?(@.n < 2)]'"],
    ['$.list[?(n)]', "Unsupported filter expression '?(n)' in '$.list[?(n)]'"],
    ['$.list[?(@.n == a\n)]', "Unsupported filter literal 'a' in '$.list[?(@.n == a\\u000a)]'"],
  ])('says what it does not support in %j', (target, message) => {
    expect(() => parseTarget(target)).toThrow(new OverlayError(message));
  });

  it('quotes the first 256 characters of a long target, on one line', () => {
    const key = `/pets\u0007${'x'.repeat(300)}`;
    const shown = `$['/pets\\u0007${'x'.repeat(247)}...`;
    expect(() => apply({}, { target: `$['${key}'].`, update: 1 })).toThrow(
      expect.objectContaining({
        message: `Invalid JSONPath segment after '.' in '${shown}'`,
        context: { target: shown },
      }),
    );
    expect(() => apply({}, { target: `$['${key}']` })).toThrow(expect.objectContaining({ context: { index: 0, target: shown } }));
  });

  it('counts the members of a list only, and applies a filter behind another one', () => {
    const document = { map: { 0: 'a' }, list: [{ n: 1, in: [{ m: 2 }, { m: 3 }] }] };
    expect(found(document, '$.map[0]')).toEqual([]);
    expect(found(document, '$.list[-1].n')).toEqual([['n', 1]]);
    expect(found(document, '$.list[?(@.n == 1)].in[?(@.m == 3)]')).toEqual([[1, { m: 3 }]]);
  });

  it('chooses by the properties an object has of its own', () => {
    const document = { a: { x: 1 }, b: { constructor: 'own', x: 2 } };
    expect(found(document, '$[?(@.constructor)]')).toEqual([['b', document.b]]);
    expect(found(document, '$[?(@.toString)]')).toEqual([]);
    expect(found(document, "$[?(@.toString != 'x')]")).toHaveLength(2);
  });

  it('names a place once, when several steps lead to it', () => {
    const document = { a: { a: { b: 1 } } };
    expect(found(document, '$..a..b')).toEqual([['b', 1]]);
    expect(found(document, '$..a..[?(@.b)]')).toEqual([['a', { b: 1 }]]);
  });

  it('looks at a limited number of values, a list or map as five', () => {
    const document = { list: Array.from({ length: 100 }, (_, id) => ({ id })) };
    expect(found(document, '$.list[*]', 110)).toHaveLength(100);
    expect(() => found(document, '$.list[*]', 109)).toThrow(
      new OverlayError(
        `The actions of the overlay look at more than 109 values of the document together. Name the place of a target ` +
          `($.paths['/pets'].get) instead of searching for it with '..' or '*'`,
      ),
    );
    expect(() => found(document, '$..nothing', 101)).toThrow(expect.objectContaining({ context: { maxOverlayLooks: 101 } }));
    const search = new TargetSearch(document, 1_000);
    expect(() => {
      for (let id = 0; id < 100; id++) search.find(parseTarget(`$.list[?(@.id != ${id})]`));
    }).toThrow(OverlayError);
  });

  it('searches once for the actions that differ in the value of a filter only', () => {
    const operations = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`/p${index}`, { get: { id: `g${index}` } }]));
    const search = new TargetSearch(operations, 16_000);
    for (let index = 0; index < 100; index++) {
      const targets = search.find(parseTarget(byId(`g${index}`)));
      expect(targets).toEqual([{ parent: operations[`/p${index}`], key: 'get', value: { id: `g${index}` } }]);
      const update = { id: `renamed${index}` };
      search.updating(targets, update, JSON.stringify(update));
      Object.assign(targets[0].value as object, update);
    }
    // A search for each action would look at 40,000 values
    for (let index = 0; index < 99; index++) search.removed(search.find(parseTarget(byId(`renamed${index}`))));
  });
});

describe('actions with one filter, after a change of the document', () => {
  const both = (path?: string): OverlayAction[] => [
    { target: byId('x', path), update: { seen: 1 } },
    { target: byId('y', path), update: { seen: 1 } },
  ];

  it('finds an object by the value it has got', () => {
    const document = { a: { m: { id: 'x' }, n: { id: 'z' } } };
    const renamed = apply(document, both()[0], { target: '$.a.n', update: { id: 'y' } }, both()[1]);
    expect(renamed).toEqual({ a: { m: { id: 'x', seen: 1 }, n: { id: 'y', seen: 1 } } });
  });

  it.each<[string, OverlayAction]>([
    ['an object that had no such field', { target: '$.a.n', update: { id: 'y' } }],
    ['an object that is new', { target: '$.a', update: { o: { id: 'y' } } }],
    ['an object that is new in one with the field', { target: '$.a', update: { id: 'z', o: { id: 'y' } } }],
    ['an object behind the field itself', { target: '$.a', update: { id: { id: 'y' } } }],
  ])('finds %s', (_, change) => {
    const { unmatched } = applyOverlayActions(
      { a: { id: 'w', m: { id: 'x' }, n: {} } },
      { overlay: '1.0.0', actions: [both()[0], change, both()[1]] },
    );
    expect(unmatched).toEqual([]);
  });

  it.each<[string, OverlayAction]>([
    ['with what holds it', { target: '$.a', remove: true }],
    ['by a value in its place', { target: '$.a', update: { m: 1 } }],
    ['by a value in the place of what holds it', { target: '$.a', update: 1 }],
  ])('does not find an object that is gone, %s', (_, change) => {
    const { unmatched } = applyOverlayActions(
      { a: { m: { id: 'y' } }, b: { m: { id: 'x' } } },
      { overlay: '1.0.0', actions: [both()[0], change, both()[1]] },
    );
    expect(unmatched).toEqual([{ index: 2, target: byId('y') }]);
  });

  it('does not find one that was in another, removed one', () => {
    const { document, unmatched } = applyOverlayActions(
      { a: { id: 'x', in: { id: 'y' } }, b: { id: 'z' } },
      { overlay: '1.0.0', actions: [{ target: byId('x', '$..'), remove: true }, both('$..')[1]] },
    );
    expect(document).toEqual({ b: { id: 'z' } });
    expect(unmatched).toHaveLength(1);
  });

  it('removes from a list those it names, whatever was removed before', () => {
    const list = ['x', 'a', 'y', 'b', 'x'].map((id) => ({ id }));
    const removed = apply({ list }, { target: byId('x'), remove: true }, { target: byId('y'), remove: true });
    expect(removed).toEqual({ list: [{ id: 'a' }, { id: 'b' }] });
  });
});
