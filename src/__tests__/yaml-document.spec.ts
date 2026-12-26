import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fromArazzo } from '../arazzo';
import { ArazzoError, LoadError, ParseError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { MAX_REPEATED_VALUES, assertBoundedExpansion } from '../json-copy';
import { parse } from 'yaml';
import { MAX_YAML_ALIASES, parseYamlText } from '../yaml-document';
import { createLoopbackServer, type LoopbackHandler } from './helpers/loopback';

const header = "openapi: 3.0.3\ninfo: {title: t, version: '1'}\npaths: {}\n";

function aliasGraphYaml(depth: number): string {
  let text = `${header}x-a0: &a0 []\n`;
  for (let level = 1; level <= depth; level++) text += `x-a${level}: &a${level} [*a${level - 1}, *a${level - 1}]\n`;
  return text;
}

function scalarAliasesYaml(count: number): string {
  let text = `${header}x-list:\n`;
  for (let index = 0; index < count; index++) text += `  - &v${index} value\n  - *v${index}\n`;
  return text;
}

function sharedGraph(depth: number): Record<string, unknown> {
  let shared: unknown = [];
  for (let level = 0; level < depth; level++) shared = [shared, shared];
  return { openapi: '3.0.3', info: { title: 't', version: '1' }, paths: {}, 'x-shared': shared };
}

describe('parseYamlText', () => {
  it('parses a document with a few aliases like yaml.parse', () => {
    const text = `${header}x-error: &error {type: object}\nx-uses: [*error, *error]\n`;
    const parsed = parseYamlText(text) as Record<string, unknown[]>;
    expect(parsed['x-uses']).toEqual([{ type: 'object' }, { type: 'object' }]);
  });

  /** What `read` throws for `text`, without the code frame `yaml` adds after an empty line */
  const errorOf = (read: (text: string) => unknown, text: string) => {
    try {
      read(text);
    } catch (error: unknown) {
      const { name, code, pos, linePos, message } = error as Record<string, unknown>;
      return { name, code, pos, linePos, message: String(message).split('\n\n', 1)[0].replace(/:$/, '') };
    }
    return 'no error';
  };

  it.each([
    ['a repeated key', 'a: 1\nb: 2\n  \na: 3\n'],
    ['one with an anchor and a tag', 'a: 1\n&b !!str a: 2\n'],
    ['one in quotes', 'a: 1\n"a": 2\n'],
    ['one written as another number', 'x: {1: a, 0x1: b}\n'],
    ['one in a flow map without values', 'x:\n  - {b, a,  b}\n'],
    ['an empty one', '~: 1\n: 2\n'],
    ['one in a set', '!!set {a, a}\n'],
    ['one before another mistake', 'a: 1\na: 2\nb: "\\q"\n'],
    ['one after another mistake', 'b: "\\q"\na: 1\na: 2\n'],
    ['a mistake alone', 'a: [1\n'],
    ['one in a map before one in the map around it', 'a:\n  x: 1\n  x: 2\nb: 1\nb: 2\n'],
    ['one in a map behind one in the map around it', 'b: 1\nb: 2\na:\n  x: 1\n  x: 2\n'],
  ])('throws the first YAML error, as `yaml` words it: %s', (_, text) => {
    const error = errorOf(parseYamlText, text);
    expect(error).toMatchObject({
      name: 'YAMLParseError',
      message: expect.stringMatching(/ at line \d+, column \d+$/),
    });
    expect(error).toEqual(errorOf(parse, text));
  });

  it.each([
    ['a number and the text of it', '1: a\n"1": b\n'],
    ['the same key in two maps', 'a: {b: 1}\nc: {b: 2}\n'],
    ['no number is another one', '.nan: a\n.nan: b\n'],
    ['an alias', '&a x: 1\ny: {*a : 1, z: 2}\n'],
  ])('reads what is no repeated key like yaml.parse: %s', (_, text) => {
    expect(parseYamlText(text)).toEqual(parse(text));
  });

  it('reads a map of many keys in one pass', () => {
    const keys = Array.from({ length: 60_000 }, (_, i) => `k${i}`);
    const started = Date.now();
    expect(Object.keys(parseYamlText(`x: {${keys.join(',')}}\n`) as object)).toEqual(['x']);
    expect(() => parseYamlText(`x: {${keys.join(',')},k59999}\n`)).toThrow(
      /^Map keys must be unique at line 1, column/,
    );
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it.each(['', '%YAML 1.1\n---\n'])('reads an ordered map as the list of its pairs (%j)', (version) => {
    const text = `${version}x: !!omap [a: 1, b: 2]\n`;
    expect(parseYamlText(text)).toEqual({ x: [{ a: 1 }, { b: 2 }] });
    const pairs = Array.from({ length: 60_000 }, (_, i) => `k${i}: 1`);
    const started = Date.now();
    expect(parseYamlText(`${version}x: !!omap [${pairs.join(',')}]\n`)).toHaveProperty(['x', 59_999, 'k59999'], 1);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it(`refuses more than ${MAX_YAML_ALIASES} aliases before resolving them`, () => {
    const started = Date.now();
    expect(() => parseYamlText(scalarAliasesYaml(MAX_YAML_ALIASES + 1))).toThrow(
      `The YAML document uses more than ${MAX_YAML_ALIASES} aliases`,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it(`accepts exactly ${MAX_YAML_ALIASES} aliases`, () => {
    expect(() => parseYamlText(scalarAliasesYaml(MAX_YAML_ALIASES))).not.toThrow();
  });

  it('resolves the aliases of an alias graph without reading the document again for each', () => {
    const uses = (name: string) => `[${Array(500).fill(name).join(', ')}]`;
    const started = Date.now();
    const parsed = parseYamlText(`x: &x []\na: &a ${uses('*x')}\nb: ${uses('*a')}\n`) as Record<string, unknown[]>;
    expect(parsed['b']).toEqual(Array(500).fill(Array(500).fill([])));
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('reads many unknown tags on a long line', () => {
    const started = Date.now();
    expect(parseYamlText(`x: [${'!a 1,'.repeat(2_000)}] # ${'\r'.repeat(8_000)}x`)).toEqual({
      x: Array(2_000).fill('1'),
    });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it.each(['', '\ufeff', '# a comment\n'])('refuses a tag prefix every tag would write out (%j)', (start) => {
    const text = (length: number) => `${start}%TAG ! ${'t'.repeat(length)}\n---\nx: !a 1\n`;
    expect(parseYamlText(text(256))).toEqual({ x: '1' });
    expect(() => parseYamlText(text(257))).toThrow('The YAML document has a %TAG prefix of more than 256 characters');
  });

  it.each(['\n', ' \r\n'])('refuses blank lines that every comment behind them reads again (%j)', (line) => {
    const text = (lines: number) => `x: 1\n${line.repeat(lines)}#\n #\ny: 2\n`;
    expect(parseYamlText(text(1_000))).toEqual({ x: 1, y: 2 });
    expect(() => parseYamlText(text(1_001))).toThrow('The YAML document has more than 1000 blank lines in a row');
  });

  it('refuses an alias graph that expands past the limit', () => {
    const started = Date.now();
    expect(() => parseYamlText(aliasGraphYaml(30))).toThrow(/expand to more than/);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('assertBoundedExpansion', () => {
  it('accepts values without sharing, and primitives', () => {
    expect(() => assertBoundedExpansion({ a: [1, 2, { b: 'c' }] })).not.toThrow();
    expect(() => assertBoundedExpansion('text')).not.toThrow();
    expect(() => assertBoundedExpansion(null)).not.toThrow();
  });

  it('accepts an object shared a few times', () => {
    const schema = { type: 'object', properties: { id: { type: 'string' } } };
    expect(() => assertBoundedExpansion({ a: schema, b: schema, c: [schema, schema] })).not.toThrow();
  });

  it(`refuses sharing that repeats more than ${MAX_REPEATED_VALUES} values`, () => {
    expect(() => assertBoundedExpansion(sharedGraph(40))).toThrow(ParseError);
  });

  it('leaves a cycle to the copy that follows', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic['self'] = cyclic;
    expect(() => assertBoundedExpansion(cyclic)).not.toThrow();
  });

  it('counts the holes of a sparse array, which a copy writes as null', () => {
    let shared: unknown = new Array(10_000);
    for (let level = 0; level < 17; level++) shared = [shared, shared];
    expect(() => assertBoundedExpansion(shared)).toThrow(ParseError);
  });
});

describe('YAML 1.1 merge keys', () => {
  const version = '%YAML 1.1\n---\n';
  const list = (length: number) => `[${Array(length).fill('1').join(',')}]`;

  it.each([
    ['one map', 'a: &a {k: 1, l: 2}\nb: {<<: *a, l: 3}\n'],
    ['several', 'a: &a {k: 1}\nb: &b {k: 2, l: 2}\nc: {<<: [*a, *b, {m: 3}], n: 4}\n'],
    ['a map with a merge key', 'a: &a {k: 1}\nb: &b {<<: *a, l: 2}\nc: {<<: *b}\n'],
    ['a map written there', 'a: {<<: {k: 1}, l: 2}\n'],
    ['none, for a key in quotes', 'a: &a {k: 1}\nb: {"<<": *a}\n'],
    ['a map used 150 times', `a: &a {k: 1}\nb: [${Array(150).fill('{<<: *a}').join(', ')}]\n`],
  ])('merges %s, like yaml.parse', (_, text) => {
    expect(parseYamlText(`${version}${text}`)).toEqual(parse(`${version}${text}`, { maxAliasCount: -1 }));
  });

  it.each([
    ['with a tag, in YAML 1.2', 'a: &a {k: 1}\nb: {!!merge <<: *a, l: 2}\n', { a: { k: 1 }, b: { k: 1, l: 2 } }],
    ['no merge key, in YAML 1.2', 'a: &a {k: 1}\nb: {<<: *a}\n', { a: { k: 1 }, b: { '<<': { k: 1 } } }],
  ])('reads %s', (_, text, expected) => {
    expect(parseYamlText(text)).toEqual(expected);
  });

  it('leaves the message for what cannot be merged to `yaml`', () => {
    expect(() => parseYamlText(`${version}a: {<<: 1}\n`)).toThrow('Merge sources must be maps or map aliases');
  });

  const doubled = Array.from({ length: 30 }, (_, i) => `l${i + 1}: &a${i + 1} {x: {<<: *a${i}}, y: {<<: *a${i}}}\n`);
  const anchors = Array.from({ length: 50_000 }, (_, i) => `&n${i} 1`).join(',');
  it.each([
    ['maps that double at each level', `l0: &a0 {k: v}\n${doubled.join('')}`],
    ['a large map many times', `a: &a {k: ${list(10_000)}}\nb: [${Array(60).fill('{<<: *a}').join(',')}]\n`],
    [
      'a large map whose name goes to another at the end of the list',
      `a: &a {k: ${list(10_000)}}\nb: {<<: [${'*a,'.repeat(60)} &a {}]}\n`,
    ],
    ['the map it is in', `a: &a {k: ${list(10_000)}, <<: *a}\n`],
    ['a map around the one it is in', `a: &a {k: ${list(10_000)}, l: {m: {<<: [*a]}}}\n`],
    ['maps with aliases behind many anchors', `n: [${anchors}]\nl0: &a0 {k: *n0}\n${doubled.slice(0, 16).join('')}`],
  ])('refuses merge keys that repeat %s, quickly', (_, text) => {
    const started = Date.now();
    expect(() => parseYamlText(`${version}${text}`)).toThrow(
      `The merge keys of the YAML document repeat more than ${MAX_REPEATED_VALUES} values`,
    );
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe('loaders refuse values that expand without bound', () => {
  it('fromYAML rejects an alias graph with a ParseError', async () => {
    const started = Date.now();
    await expect(OpenAPIToolGenerator.fromYAML(aliasGraphYaml(30))).rejects.toThrow(ParseError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('fromArazzo shows a YAML error in one line, like fromYAML', async () => {
    const text = 'info:\n  title: "a\n';
    await expect(fromArazzo(text, { sources: {} })).rejects.toThrow(
      /^Failed to parse Arazzo document: Missing closing "quote at line \d+, column \d+$/,
    );
    await expect(OpenAPIToolGenerator.fromYAML(text)).rejects.toThrow(
      /^Failed to parse YAML: Missing closing "quote at line \d+, column \d+$/,
    );
  });

  it('fromYAML rejects too many aliases', async () => {
    await expect(OpenAPIToolGenerator.fromYAML(scalarAliasesYaml(MAX_YAML_ALIASES + 1))).rejects.toThrow(
      /more than \d+ aliases/,
    );
  });

  it('fromJSON rejects a shared object graph instead of expanding it', async () => {
    const started = Date.now();
    await expect(OpenAPIToolGenerator.fromJSON(sharedGraph(40))).rejects.toThrow(/expand to more than/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('fromJSON still loads a document that reuses one object', async () => {
    const response = { description: 'ok' };
    const document = {
      openapi: '3.0.3',
      info: { title: 't', version: '1' },
      paths: { '/a': { get: { responses: { 200: response } } }, '/b': { get: { responses: { 200: response } } } },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(document);
    expect(await generator.generateTools()).toHaveLength(2);
  });

  it('fromFile rejects an alias graph with a LoadError', async () => {
    const file = path.join(os.tmpdir(), `alias-graph-${process.pid}-${Date.now()}.yaml`);
    fs.writeFileSync(file, aliasGraphYaml(30));
    try {
      await expect(OpenAPIToolGenerator.fromFile(file)).rejects.toThrow(LoadError);
    } finally {
      fs.unlinkSync(file);
    }
  });

  describe('fromURL', () => {
    let handler: LoopbackHandler;
    const loopback = createLoopbackServer(() => handler);
    let baseUrl: string;

    beforeAll(async () => {
      baseUrl = await loopback.listen();
    });

    afterAll(async () => {
      await loopback.close();
    });

    it('rejects an alias graph served as YAML with a LoadError', async () => {
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/yaml' });
        res.end(aliasGraphYaml(30));
      };
      await expect(
        OpenAPIToolGenerator.fromURL(`${baseUrl}/spec.yaml`, { refResolution: { allowInternalIPs: true } }),
      ).rejects.toThrow(LoadError);
    });
  });

  it('fromArazzo rejects an alias graph with an ArazzoError', async () => {
    const text = `arazzo: 1.0.0\ninfo: {title: t, version: '1'}\nx-a0: &a0 []\n${Array.from(
      { length: 30 },
      (_, index) => `x-a${index + 1}: &a${index + 1} [*a${index}, *a${index}]`,
    ).join('\n')}\n`;
    await expect(fromArazzo(text, { sources: {} })).rejects.toThrow(ArazzoError);
  });

  it('fromArazzo rejects a shared object graph', async () => {
    const document = { ...sharedGraph(40), arazzo: '1.0.0' };
    await expect(fromArazzo(document as never, { sources: {} })).rejects.toThrow(/expand to more than/);
  });
});

describe('the repetition limit', () => {
  function repeatedLeaves(copies: number): Record<string, unknown> {
    const leaf = { name: 'body', in: 'body', required: true };
    return { list: Array.from({ length: copies }, () => leaf) };
  }

  it('accepts a document whose shared values repeat exactly the limit', () => {
    expect(() => assertBoundedExpansion(repeatedLeaves(MAX_REPEATED_VALUES / 4 + 1))).not.toThrow();
  });

  it('refuses one repetition more', () => {
    expect(() => assertBoundedExpansion(repeatedLeaves(MAX_REPEATED_VALUES / 4 + 2))).toThrow(ParseError);
  });
});
