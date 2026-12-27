/** Runs the example as its README does: from the command line, with the built package. */
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fixturePath } from '../../e2e/helpers/fixtures';

const command =
  (script: string) =>
  (...args: string[]) =>
    spawnSync(process.execPath, [join(__dirname, script), ...args], { encoding: 'utf8' });
const run = command('example.mjs');

describe('example: score', () => {
  it('prints the score, what to fix first and the tools that need it most', () => {
    const { status, stdout } = run(fixturePath('petstore-3.0.yaml'));

    expect(status).toBe(0);
    expect(stdout).toContain('87 of 100, grade B: 19 tool(s), about 2337 tokens\n  discovery  96\n');
    expect(stdout).toContain('What to fix first:\n  +5 missing-error-schema, 19 tool(s)\n');
    expect(stdout).toContain('  75 deletePet (/paths/~1pet~1{petId}/delete)\n    -10 The agent has to fill in a credential itself: api_key.\n');
  });

  it('says first what concerns the whole API', () => {
    const { stdout } = run(fixturePath('github-trimmed-3.0.json'));

    expect(stdout).toContain('78 tool(s) take about');
    expect(stdout).toContain('Load only the tools a task needs');
    expect(stdout.indexOf('Load only the tools a task needs')).toBeLessThan(stdout.indexOf('What to fix first:'));
  });

  it('fails a build when the score is below the minimum', () => {
    expect(run(fixturePath('petstore-3.0.yaml'), '87').status).toBe(0);

    const { status, stderr } = run(fixturePath('petstore-3.0.yaml'), '88');
    expect(status).toBe(1);
    expect(stderr).toContain('The score is below 88.');
  });

  it('loads a URL with the checks of fromURL', () => {
    for (const url of ['http://127.0.0.1/openapi.json', 'HTTP://127.0.0.1/openapi.json']) {
      expect(run(url).stderr).toContain('Host "127.0.0.1" maps to a blocked internal address');
    }
  });

  it('says how it is used when the spec is missing or the minimum is no score', () => {
    const usage = { status: 2, stderr: 'Usage: node example.mjs <file or URL> [minimum score, 0 to 100]\n' };
    expect(run()).toMatchObject(usage);
    for (const minimum of ['', ' ', '9O', '-1', '101', '-Infinity']) {
      expect(run(fixturePath('petstore-3.0.yaml'), minimum)).toMatchObject(usage);
    }
  });

  it('prints nothing of a spec that a terminal or a CI log would obey', () => {
    const folder = mkdtempSync(join(tmpdir(), 'score-example-'));
    try {
      const evil = '\u001b[2J\u009b2J\n::error::pwned\n##[error]pwned##vso[task.complete]';
      const operation = { operationId: evil, summary: evil, parameters: [{ name: evil, in: 'query', schema: {} }], responses: {} };
      // The library warns of a tool it cannot make, and quotes the spec
      const tooDeep = JSON.parse('['.repeat(1100) + ']'.repeat(1100));
      const broken = { ...operation, parameters: [{ name: 'q', in: 'query', schema: { type: 'string', [`x-${evil}`]: tooDeep } }] };
      const spec = { openapi: '3.0.3', info: { title: evil, version: '1' }, paths: { [`/${evil}`]: { get: operation, post: { ...operation, servers: 5 }, put: broken } } };
      writeFileSync(join(folder, 'openapi.json'), JSON.stringify(spec));

      // The error of one it cannot read quotes it
      writeFileSync(join(folder, 'broken.yaml'), `openapi: "3.0.3${evil}`);

      const [scored, unread] = ['openapi.json', 'broken.yaml'].map((file) => run(join(folder, file)));
      expect([scored.status, unread.status]).toEqual([0, 2]);
      expect(scored.stdout).toContain('The tools that need it most:');
      expect(scored.stderr).toMatch(/^Failed to generate tool for PUT .+: The `x-.+\n$/);
      expect(unread.stderr).toMatch(/^Failed to load OpenAPI spec from file: .+\n$/);
      for (const { stdout, stderr } of [scored, unread]) {
        expect(stdout + stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]|^\s*::|##\w*\[/m);
      }
    } finally {
      rmSync(folder, { recursive: true });
    }
  });
});

describe('example: score changes', () => {
  const compare = command('changes.mjs');
  const createOrder = (schema: object, more: object = {}) => ({
    operationId: 'createOrder',
    requestBody: { content: { 'application/json': { schema } } },
    responses: { '200': { description: 'OK' } },
    ...more,
  });
  const shop = (paths: object) =>
    JSON.stringify({ openapi: '3.0.3', info: { title: 'Shop', version: '1.0.0' }, servers: [{ url: 'https://shop.example' }], paths });
  let folder: string;
  const save = (name: string, text: string) => {
    writeFileSync(join(folder, name), text);
    return join(folder, name);
  };
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'score-changes-'));
  });
  afterAll(() => rmSync(folder, { recursive: true }));

  it('prints what its README shows, and fails a build for what is new', () => {
    const before = save('before.json', shop({ '/orders': { post: createOrder({ type: 'object' }) } }));
    const fixed = createOrder({ properties: { sku: { type: 'string' } } }, { summary: 'Create an order for a customer.' });
    const after = save('after.json', shop({ '/orders': { post: fixed } }));

    const { status, stdout, stderr } = compare(before, after);
    expect([status, stderr]).toEqual([1, '']);
    const readme = readFileSync(join(__dirname, 'README.md'), 'utf8');
    const [, shown] = /\`\`\`text\n(\d+ -> [\s\S]*?)\`\`\`/.exec(readme)!;
    expect(stdout).toBe(shown);

    // The other way round, what is lost is new
    expect(compare(after, before).stdout).toContain('2 new, 1 solved');
  });

  it('lets a build pass when nothing is new, whatever is still open', () => {
    const petstore = fixturePath('petstore-3.0.yaml');
    const { status, stdout } = compare(petstore, petstore);
    expect(status).toBe(0);
    expect(stdout).toMatch(/^87 -> 87 of 100: 0 new, 0 solved, \d+ still open\n$/);
  });

  it('says what concerns the whole API', () => {
    const valid = save('valid.json', shop({ '/orders': { post: createOrder({ type: 'object' }) } }));
    const invalid = save('invalid.json', shop({ orders: {}, '/orders': { post: createOrder({ type: 'object' }) } }));
    expect(compare(valid, invalid).stdout).toContain('New:\n  invalid-document, the whole API\n');
  });

  it('says how it is used, and which spec it cannot read', () => {
    const petstore = fixturePath('petstore-3.0.yaml');
    for (const files of [[], [petstore], [petstore, petstore, petstore]]) {
      expect(compare(...files)).toMatchObject({ status: 2, stderr: 'Usage: node changes.mjs <spec before> <spec after>\n' });
    }
    const { status, stderr } = compare(petstore, join(folder, 'missing.yaml'));
    expect(status).toBe(2);
    expect(stderr).toMatch(/^Failed to load OpenAPI spec from file: .+\n$/);
  });

  it('fails a build for an issue that costs more than before', () => {
    const inputs = (typed: number) => {
      const properties = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`field${i}`, i < typed ? { type: 'string' } : {}]));
      return shop({ '/orders': { post: createOrder({ type: 'object', properties }) } });
    };
    const [better, worse] = [save('better.json', inputs(9)), save('worse.json', inputs(0))];
    const { status, stdout } = compare(better, worse);
    expect(status).toBe(1);
    expect(stdout).toMatch(/ 0 new, 0 solved, \d still open\n\nWorse:\n {2}untyped-inputs, createOrder \(/);
    expect(compare(worse, better).status).toBe(0);
  });

  it('prints nothing of a spec that a terminal or a CI log would obey', () => {
    const evil = '\u001b[2J\u009b2J\n::error::pwned\n##[error]pwned##vso[task.complete]';
    const operation = { operationId: evil, summary: evil, parameters: [{ name: evil, in: 'query', schema: {} }], responses: {} };
    const plain = save('plain.json', shop({}));
    const spec = save('evil.json', shop({ [`/${evil}`]: { get: operation, post: { ...operation, servers: 5 } } }));
    for (const files of [
      [plain, spec],
      [spec, plain],
    ]) {
      const { stdout, stderr } = compare(...files);
      expect(stdout + stderr).toContain('of 100:');
      expect(stdout + stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]|^\s*::|##\w*\[/m);
    }
  });
});
