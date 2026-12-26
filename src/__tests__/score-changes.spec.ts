import { OpenAPIToolGenerator } from '../generator';
import type { ScoreReport } from '../score';
import { compareScores, type ScoreChange } from '../score-changes';

const described = 'Find an order by its id, with the items it holds.';
const pet = { type: 'object', properties: { id: { type: 'string', description: 'The id of the order' } } };
const answer = (description: string) => ({ description, content: { 'application/json': { schema: pet } } });
const complete = (operationId: string, more: object = {}) => ({
  operationId,
  summary: `${described} (${operationId})`,
  responses: { 200: answer('Found'), 404: answer('Not found') },
  ...more,
});
const documentWith = (paths: object, more: object = {}) => ({
  openapi: '3.1.0',
  info: { title: 'Shop', version: '1' },
  servers: [{ url: 'https://shop.example' }],
  paths,
  ...more,
});
const score = async (paths: object, more: object = {}): Promise<ScoreReport> =>
  (await OpenAPIToolGenerator.fromJSON(documentWith(paths, more))).score();
const brief = (changes: ScoreChange[]) => changes.map(({ code, name, pointer }) => [code, name, pointer]);

describe('compareScores', () => {
  it('sorts the issues of a tool into new, solved and open', async () => {
    const before = await score({ '/orders': { get: { ...complete('listOrders'), summary: undefined } } });
    const after = await score({
      '/orders': { get: { ...complete('listOrders'), responses: { 200: answer('Found') } } },
    });
    const changes = compareScores(before, after);

    const place = { name: 'listOrders', method: 'get', path: '/orders', pointer: '/paths/~1orders/get' };
    expect(changes.new).toEqual([
      { ...after.tools[0].issues.find((i) => i.code === 'missing-error-response'), ...place },
    ]);
    expect(changes.solved).toEqual([
      { ...before.tools[0].issues.find((i) => i.code === 'missing-description'), ...place },
    ]);
    expect(changes.open).toEqual([]);
    expect(changes).toMatchObject({ sameRules: true, gain: 10, added: [], removed: [] });
    expect(changes.gain).toBe(after.score - before.score);
  });

  it('says of an open issue what it cost before', async () => {
    const input = (name: string, description?: string) => ({
      name,
      in: 'query',
      schema: { type: 'string' },
      description,
    });
    const get = (...parameters: object[]) => ({ '/orders': { get: complete('findOrders', { parameters }) } });
    const before = await score(get(input('shop', 'The shop that sold it'), input('day')));
    const after = await score(get(input('shop'), input('day')));

    const { open, gain } = compareScores(before, after);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ code: 'undescribed-inputs', name: 'findOrders', points: 12, pointsBefore: 6 });
    expect(gain).toBe(-6);
  });

  it('finds an operation again by its method and path, whatever its tool is called', async () => {
    const operation = { summary: 'Order', responses: complete('').responses };
    const {
      new: found,
      solved,
      open,
      added,
      removed,
    } = compareScores(
      await score({ '/orders': { get: operation } }),
      await score({ '/orders': { get: { ...operation, operationId: 'readOrder' } } }),
    );

    expect(brief(found)).toEqual([]);
    expect(brief(solved)).toEqual([['missing-operation-id', 'readOrder', '/paths/~1orders/get']]);
    expect(brief(open)).toEqual([['vague-description', 'readOrder', '/paths/~1orders/get']]);
    expect([added, removed]).toEqual([[], []]);
  });

  it('else by the name of its tool, so a move to another path makes no issue new', async () => {
    const vague = complete('readOrder', { summary: 'Order' });
    const changes = compareScores(
      await score({ '/v1/orders': { get: vague }, '/v1/shops': { get: complete('listShops') } }),
      await score({ '/v2/orders': { get: vague }, '/v1/shops': { get: complete('listShops') } }),
    );

    expect(brief(changes.open)).toEqual([['vague-description', 'readOrder', '/paths/~1v2~1orders/get']]);
    expect(changes).toMatchObject({ new: [], solved: [], added: [], removed: [], gain: 0 });
  });

  /** Operations without an `operationId`, so the name of each tool is made of its method and path. Each lacks an error response. */
  const unnamed = (...places: string[]) => {
    const paths: Record<string, object> = {};
    for (const place of places) {
      const [method, path] = place.split(' ');
      const parameters = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
        ...{ name, in: 'path', required: true, description: `The ${name} of the order` },
        schema: { type: 'string' },
      }));
      paths[path] = {
        [method]: { summary: `${described} (${path})`, parameters, responses: { 200: answer('Found') } },
      };
    }
    return score(paths);
  };

  it.each([
    ['its version', 'get /v1/orders', 'get /v2/orders'],
    ['its version, after other parts', 'get /api/v1/orders/{id}', 'get /api/v2beta1/orders/{id}'],
    ['a version it did not have', 'get /orders', 'get /V1.1/orders'],
    ['a version that is a number', 'get /rest/2/orders', 'get /rest/3.1/orders'],
    ['a version that is a date', 'get /2023-10/orders', 'get /2024-01-15-preview/orders'],
    ['the name of a parameter', 'get /orders/{id}/items/{sku}', 'get /orders/{orderId}/items/{itemSku}'],
    ['both', 'delete /v1/orders/{id}', 'delete /orders/{orderId}'],
  ])('else by its path, when only %s changed', async (_, was, is) => {
    const changes = compareScores(await unnamed(was, 'get /shops'), await unnamed(is, 'get /shops'));
    expect(changes).toMatchObject({ gain: 0, new: [], solved: [], added: [], removed: [] });
    const codes = changes.open.filter(({ path }) => path === is.split(' ')[1]).map(({ code }) => code);
    expect(codes).toEqual(['missing-operation-id', 'missing-error-response']);
  });

  it.each([
    ['another method', 'get /v1/orders', 'put /v2/orders'],
    ['another path', 'get /v1/orders', 'get /v1/shops'],
    ['a parameter where a name was', 'get /orders/open', 'get /orders/{state}'],
    ['a parameter where nothing was', 'get /orders/', 'get /orders/{state}'],
    ['a number that is no version', 'get /errors/404', 'get /errors/500'],
    ['a word that starts like a version', 'get /vat/orders', 'get /orders'],
    ['a word with a date in it', 'get /since-2024-01-01/orders', 'get /orders'],
  ])('does not take an operation for one with %s', async (_, was, is) => {
    const changes = compareScores(await unnamed(was), await unnamed(is));
    expect(changes).toMatchObject({ open: [], solved: [] });
    expect(changes.new.map(({ code }) => code)).toEqual(['missing-operation-id', 'missing-error-response']);
    expect([changes.added.length, changes.removed.length]).toEqual([1, 1]);
  });

  it('finds one operation again for each that went, and by its name before its path', async () => {
    // One of two new versions is the old one, and the newer one of two that went is the new one
    const [one, two] = [await unnamed('get /v1/orders'), await unnamed('get /v2/orders', 'get /v3/orders')];
    const [v1, v2, v3] = ['v1', 'v2', 'v3'].map((version) => `/paths/~1${version}~1orders/get`);
    expect(compareScores(one, two)).toMatchObject({ added: [v3], removed: [] });
    expect(compareScores(two, one)).toMatchObject({ added: [], removed: [v2] });
    // A version that stays is itself
    const both = await unnamed('get /v1/orders', 'get /v2/orders');
    expect(compareScores(both, two)).toMatchObject({ added: [], removed: [] });
    expect(compareScores(one, both)).toMatchObject({ added: [v2], removed: [] });

    const named = (first: string, second: string, id: string) =>
      score({ [first]: { get: complete('listOrders') }, [second]: { get: complete(id) } });
    const changes = compareScores(await named('/v1/orders', '/old', 'x'), await named('/v3/orders', '/v2/orders', 'y'));
    expect(changes).toMatchObject({ added: [v2], removed: ['/paths/~1old/get'] });
    expect(v1).not.toBe(v3);
  });

  it('prefers the place over the name when two operations trade their names', async () => {
    const [short, long] = ['Order', described].map((summary) => ({ ...complete(''), summary }));
    const paths = (first: string, second: string) => ({
      '/a': { get: { ...short, operationId: first } },
      '/b': { get: { ...long, operationId: second } },
    });
    const changes = compareScores(await score(paths('one', 'two')), await score(paths('two', 'one')));

    expect(brief(changes.open)).toEqual([['vague-description', 'two', '/paths/~1a/get']]);
    expect(changes).toMatchObject({ new: [], solved: [], added: [], removed: [] });
  });

  it('takes an operation for one other only, and the place before the name', async () => {
    const vague = (id: string) => complete(id, { summary: 'Order' });
    const changes = compareScores(
      await score({ '/a': { get: vague('one') }, '/b': { get: complete('two') } }),
      // The name of the first went to a new operation, and it has that of one that is gone
      await score({ '/a': { get: vague('two') }, '/c': { get: complete('one') } }),
    );

    expect(brief(changes.open)).toEqual([['vague-description', 'two', '/paths/~1a/get']]);
    expect(changes).toMatchObject({ new: [], solved: [], added: ['/paths/~1c/get'], removed: ['/paths/~1b/get'] });
  });

  it('tells the operations of one path apart', async () => {
    const vague = (id: string) => complete(id, { summary: id });
    const before = await score({ '/orders': { get: vague('listOrders'), post: vague('createOrder') } });
    const after = await score({ '/orders': { post: vague('createOrder'), put: vague('replaceOrders') } });
    const changes = compareScores(before, after);

    expect(brief(changes.open)).toEqual([['vague-description', 'createOrder', '/paths/~1orders/post']]);
    expect(brief(changes.new)).toEqual([['vague-description', 'replaceOrders', '/paths/~1orders/put']]);
    expect(changes).toMatchObject({
      solved: [],
      added: ['/paths/~1orders/put'],
      removed: ['/paths/~1orders/get'],
    });
    expect(compareScores(after, before)).toMatchObject({
      added: ['/paths/~1orders/get'],
      removed: ['/paths/~1orders/put'],
    });
  });

  it('does not take two operations without a tool for the same one', async () => {
    const withoutTool = (path: string) =>
      score(
        { [path]: { get: complete('readOrder', { security: [{ missing: [] }] }) } },
        { components: { securitySchemes: {} } },
      );
    const changes = compareScores(await withoutTool('/old'), await withoutTool('/new'));

    expect(brief(changes.new.filter(({ pointer }) => pointer))).toEqual([['no-tool', undefined, '/paths/~1new/get']]);
    expect(changes).toMatchObject({ solved: [], added: ['/paths/~1new/get'], removed: ['/paths/~1old/get'] });
  });

  it('counts the issues of an operation that came as new, and those of one that went as nothing', async () => {
    const vague = (id: string) => complete(id, { summary: 'Order' });
    const changes = compareScores(
      await score({ '/old': { get: vague('readOld') }, '/kept': { get: complete('readKept') } }),
      await score({ '/new': { get: vague('readNew') }, '/kept': { get: complete('readKept') } }),
    );

    expect(brief(changes.new)).toEqual([['vague-description', 'readNew', '/paths/~1new/get']]);
    expect(changes).toMatchObject({ solved: [], open: [], added: ['/paths/~1new/get'], removed: ['/paths/~1old/get'] });
  });

  it('calls nothing solved in an operation that makes no tool any more', async () => {
    const vague = complete('readOrder', { summary: 'Order' });
    const works = await score({ '/orders': { get: vague } });
    const broken = await score(
      { '/orders': { get: { ...vague, security: [{ missing: [] }] } } },
      { components: { securitySchemes: {} } },
    );
    expect(broken.tools[0].issues.map(({ code }) => code)).toEqual(['no-tool']);

    const lost = compareScores(works, broken);
    expect(lost.new.filter(({ pointer }) => pointer)).toEqual([
      { ...broken.tools[0].issues[0], method: 'get', path: '/orders', pointer: '/paths/~1orders/get' },
    ]);
    expect(lost).toMatchObject({ solved: [], open: [], added: [], removed: [] });

    // And the other way: what it lacks shows for the first time
    const back = compareScores(broken, works);
    expect(brief(back.new)).toEqual([['vague-description', 'readOrder', '/paths/~1orders/get']]);
    expect(brief(back.solved.filter(({ pointer }) => pointer))).toEqual([
      ['no-tool', 'readOrder', '/paths/~1orders/get'],
    ]);
  });

  it('takes a path whose $ref was not read for all of its operations', async () => {
    const { info, ...shop } = documentWith({
      '/orders': { $ref: '#/components/pathItems/Orders' },
      '/shops': { get: complete('listShops') },
    });
    const pathItems = { Orders: { get: complete('listOrders'), post: complete('createOrder', { summary: 'Order' }) } };
    const scoreOf = async (document: object, load?: object) =>
      (await OpenAPIToolGenerator.fromJSON({ info, ...document }, load)).score();
    const read = await scoreOf({ ...shop, components: { pathItems } });
    const unread = await scoreOf({ ...shop, components: { pathItems } }, { dereference: false });
    expect(unread.tools.map(({ method, path }) => [method, path])).toEqual([
      [undefined, '/orders'],
      ['get', '/shops'],
    ]);

    const now = compareScores(unread, read);
    const [get, post] = ['get', 'post'].map((method) => `/paths/~1orders/${method}`);
    expect(brief(now.solved.filter(({ pointer }) => pointer))).toEqual([
      ['no-tool', 'listOrders', get],
      ['no-tool', 'createOrder', post],
    ]);
    expect(brief(now.new)).toEqual([['vague-description', 'createOrder', post]]);
    expect(now).toMatchObject({ added: [], removed: [] });

    // Also when one has the name that an operation of another path had
    const moved = await scoreOf(
      { ...shop, paths: { ...shop.paths, '/old': { get: complete('listOrders') } }, components: { pathItems } },
      { dereference: false },
    );
    expect(compareScores(moved, read)).toMatchObject({ added: [], removed: ['/paths/~1old/get'] });

    // And the other way: nothing says that its operations are gone
    const before = compareScores(read, unread);
    expect(brief(before.new.filter(({ pointer }) => pointer))).toEqual([['no-tool', undefined, '/paths/~1orders']]);
    expect(before).toMatchObject({ solved: [], added: [], removed: [] });
    expect(compareScores(unread, unread)).toMatchObject({ new: [], solved: [], added: [], removed: [] });
  });

  it('counts a path whose $ref was not read as one operation that came or went', async () => {
    const shops = { '/shops': { get: complete('listShops') } };
    const orders = { '/orders': { $ref: 'https://other.example/orders.json' } };
    const scoreOf = async (paths: object) =>
      (await OpenAPIToolGenerator.fromJSON(documentWith(paths), { secureDefaults: true })).score();
    const [without, unread] = [await scoreOf(shops), await scoreOf({ ...shops, ...orders })];

    const came = compareScores(without, unread);
    expect(came).toMatchObject({ solved: [], open: [], added: ['/paths/~1orders'], removed: [] });
    // Nothing says which method or name it has
    expect(came.new).toStrictEqual([{ ...unread.tools[0].issues[0], path: '/orders', pointer: '/paths/~1orders' }]);
    expect(compareScores(unread, without)).toMatchObject({
      new: [],
      solved: [],
      added: [],
      removed: ['/paths/~1orders'],
    });
  });

  it('puts the issues of the whole document first, then those that cost most', async () => {
    const poor = { summary: 'Order', responses: {} };
    const valid = await score({ '/orders': { get: complete('readOrder') } });
    const invalid = await score(
      { '/orders': { get: poor }, '/shops': { get: complete('readShop', { summary: undefined }) } },
      { info: {} },
    );
    const { new: found, solved } = compareScores(valid, invalid);

    expect(found[0]).toMatchObject({ code: 'invalid-document', severity: 'error' });
    expect(found[0]).not.toHaveProperty('pointer');
    const costs = found.slice(1).map(({ points }) => points);
    expect(costs).toEqual([...costs].sort((a, b) => b - a));
    expect(new Set(found.slice(1, 3).map(({ pointer }) => pointer)).size).toBe(2);

    expect(solved).toEqual([]);
    expect(compareScores(invalid, valid).solved[0].code).toBe('invalid-document');
    expect(compareScores(invalid, invalid).open[0]).toMatchObject({
      code: 'invalid-document',
      pointsBefore: found[0].points,
    });
  });

  it('puts an issue of the whole document before one that costs more', async () => {
    const valid = await score({});
    const invalid = await score(
      { '/orders': { get: complete('readOrder', { security: [{ missing: [] }] }) } },
      { info: {}, components: { securitySchemes: {} } },
    );
    expect(compareScores(valid, invalid).new.map(({ code, points }) => [code, points])).toEqual([
      ['invalid-document', 0],
      ['no-tool', 100],
    ]);
  });

  it('reads reports that were saved as JSON, and says when their rules differ', async () => {
    // A path whose $ref was not read has no method, and an operation without a tool no name
    const unread = documentWith({
      '/orders': { get: { summary: 'Order', responses: {} } },
      '/ref': { $ref: 'https://other.example/x.json' },
    });
    const report = await (await OpenAPIToolGenerator.fromJSON(unread, { secureDefaults: true })).score();
    expect(report.tools[1]).not.toHaveProperty('method');
    const saved: ScoreReport = JSON.parse(JSON.stringify(report));
    expect(compareScores(saved, report)).toEqual(compareScores(report, report));
    expect(compareScores(saved, report)).toMatchObject({
      sameRules: true,
      gain: 0,
      new: [],
      solved: [],
      added: [],
      removed: [],
    });
    expect(compareScores({ ...saved, rubricVersion: 0 }, report).sameRules).toBe(false);
  });

  it('changes neither report', async () => {
    const report = await score({ '/orders': { get: { summary: 'Order', responses: {} } } });
    const copy = JSON.stringify(report);
    const { open } = compareScores(report, report);
    open.forEach((change) => Object.assign(change, { points: 0, message: '' }));
    expect(JSON.stringify(report)).toBe(copy);
  });
});
