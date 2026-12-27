/**
 * Tests for token estimation and tool-set budget reports
 */

import { analyzeToolSet, estimateJsonTokens, estimateToolTokens } from '../token-report';
import { OpenAPIToolGenerator } from '../generator';
import type { McpOpenAPITool } from '../types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const makeTool = (name: string, extras: Partial<McpOpenAPITool> = {}): McpOpenAPITool => ({
  name,
  description: `Description for ${name}`,
  inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  mapper: [],
  metadata: { path: `/${name}`, method: 'get' },
  ...extras,
});

describe('estimateJsonTokens', () => {
  it.each([
    ['', 'a', 0, -0, 1.5, 1e21, true, null],
    [[], {}, [[], {}], [1, 'b', null]],
    [{ a: 1 }, { a: undefined }, { a: undefined, b: { c: ['x', { d: false }] } }],
  ])('counts what JSON.stringify writes, to the character', (...values) => {
    // Padded, as four lengths in a row have the same estimate
    for (const value of values) {
      for (const padding of ['', '.', '..', '...']) {
        expect([value, estimateJsonTokens([padding, value])]).toEqual([value, Math.ceil(JSON.stringify([padding, value]).length / 4)]);
      }
    }
  });

  it('counts a text by its length, without its escapes', () => {
    expect(estimateJsonTokens('\n'.repeat(98))).toBe(25);
  });

  it('counts a part as often as it is there, and refuses one that holds itself', () => {
    const part = { type: 'string' };
    expect(estimateJsonTokens([part, part, { part }])).toBe(Math.ceil(JSON.stringify([part, part, { part }]).length / 4));

    const node: Record<string, unknown> = { part };
    node['next'] = [part, { node }];
    expect(() => estimateJsonTokens({ node })).toThrow(new TypeError('A value that holds itself cannot be written as JSON'));
  });

  it('counts a value nested 100,000 levels deep', () => {
    let value: unknown = 'the end';
    for (let i = 0; i < 100_000; i++) value = [value];
    expect(estimateJsonTokens(value)).toBe(Math.ceil((200_000 + 9) / 4));
  });
});

/** The fields of a tool that a client shows a model */
const advertisedOf = ({ name, title, description, annotations, inputSchema, outputSchema }: McpOpenAPITool) => ({
  ...{ name, title, description, annotations, inputSchema, outputSchema },
});

describe('estimateToolTokens', () => {
  it('estimates ceil(chars / 4) of the advertised definition', () => {
    const tool = makeTool('t');
    const advertised = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };

    expect(estimateToolTokens(tool)).toBe(Math.ceil(JSON.stringify(advertised).length / 4));
  });

  it('counts a tool too long to write as one string, whose properties share one long text', () => {
    const described = (count: number, description: string) =>
      makeTool('t', {
        inputSchema: { properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${1000 + i}`, { description }])) } as any,
      });
    const text = 'any '.repeat(250_000);
    const [none, one] = [0, 1].map((count) => JSON.stringify(described(count, text).inputSchema).length);
    // Each property after the first has a comma before it
    const characters = JSON.stringify(advertisedOf(described(0, text))).length - none + one + 599 * (one - none + 1);
    expect(characters).toBeGreaterThan(2 ** 29);
    expect(estimateToolTokens(described(600, text))).toBe(Math.ceil(characters / 4));
  });

  it('counts what JSON.stringify writes, escapes included', () => {
    const shared = { description: 'a "quoted" \\ text\n', 'a "name"': ['\u0000', '\ud83d', '\u2028', '\u{1f600}'], default: new Date(0) };
    const odd = { undefined, call: () => 1, list: [undefined, , NaN, -0, 1e21], boolean: [true, false], none: null };
    const inputSchema = { type: 'object', properties: { a: shared, b: shared, c: { allOf: [shared, odd] } } } as any;
    const tool = makeTool('t', { title: 'The "tool"', inputSchema, outputSchema: { anyOf: [shared, {}] } as any });
    for (const padding of ['', '.', '..', '...']) {
      const padded = { ...tool, description: padding };
      expect(estimateToolTokens(padded)).toBe(Math.ceil(JSON.stringify(advertisedOf(padded)).length / 4));
    }
  });

  it('counts the escapes of long texts up to a limit, and each text by its length from there on', () => {
    const lines = '\n'.repeat(400_000);
    const tokens = (count: number) =>
      estimateToolTokens(makeTool('t', { description: '', inputSchema: { enum: Array.from({ length: count }, () => lines) } as any }));
    const [none, one, two, three] = [0, 1, 2, 3].map(tokens);
    expect(one - none).toBeGreaterThanOrEqual(200_000);
    expect(two - one).toBeGreaterThanOrEqual(200_000);
    expect(three - two).toBeLessThan(100_010);
    expect(tokens(4) - three).toBeLessThan(100_010);
  });

  it('does not take another failure for a long string', () => {
    const cyclic: any = { type: 'object' };
    cyclic.properties = { self: cyclic };
    expect(() => estimateToolTokens(makeTool('t', { inputSchema: cyclic }))).toThrow(TypeError);

    // One that holds itself so far down that JSON.stringify runs out of stack before it sees that
    let deep = cyclic.properties;
    for (let i = 0; i < 100_000; i++) deep = deep.self = { self: undefined };
    deep.self = cyclic;
    expect(() => JSON.stringify(cyclic)).toThrow(RangeError);
    expect(() => estimateToolTokens(makeTool('t', { inputSchema: cyclic }))).toThrow(TypeError);
  });

  it('includes title, annotations, and outputSchema when present', () => {
    const bare = estimateToolTokens(makeTool('t'));
    const full = estimateToolTokens(
      makeTool('t', {
        title: 'Tool Title',
        annotations: { readOnlyHint: true },
        outputSchema: { type: 'array', items: { type: 'string' } },
      }),
    );

    expect(full).toBeGreaterThan(bare);
  });

  it('grows with schema size', () => {
    const small = estimateToolTokens(makeTool('t'));
    const big = estimateToolTokens(
      makeTool('t', {
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(
            Array.from({ length: 40 }, (_, i) => [`field${i}`, { type: 'string', description: `Field ${i}` }]),
          ),
        } as any,
      }),
    );

    expect(big).toBeGreaterThan(small * 5);
  });
});

describe('analyzeToolSet', () => {
  it('reports counts, totals, and per-tool estimates sorted heaviest first', () => {
    const light = makeTool('light');
    const heavy = makeTool('heavy', {
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 30 }, (_, i) => [`f${i}`, { type: 'string', description: `Field number ${i}` }]),
        ),
      } as any,
    });
    const report = analyzeToolSet([light, heavy]);

    expect(report.toolCount).toBe(2);
    expect(report.perTool.map((t) => t.name)).toEqual(['heavy', 'light']);
    expect(report.estimatedTokens).toBe(report.perTool[0].tokens + report.perTool[1].tokens);
    expect(report.warnings).toEqual([]);
  });

  it('breaks per-tool ties by name for deterministic output', () => {
    const a = makeTool('aaa');
    const b = makeTool('bbb');
    (b as any).description = a.description.replace('bbb', 'aaa'); // equal size

    const report = analyzeToolSet([b, a]);
    expect(report.perTool[0].tokens).toBe(report.perTool[1].tokens);
    expect(report.perTool.map((t) => t.name)).toEqual(['aaa', 'bbb']);
  });

  it('warns when the tool count exceeds the recommended maximum', () => {
    const tools = Array.from({ length: 41 }, (_, i) => makeTool(`tool${i}`));
    const report = analyzeToolSet(tools);

    expect(report.warnings.some((w) => w.includes('41 tools'))).toBe(true);
    expect(report.warnings.some((w) => w.includes('curate'))).toBe(true);
  });

  it('warns when the estimated total exceeds the token budget', () => {
    const tools = [makeTool('a'), makeTool('b')];
    const report = analyzeToolSet(tools, { tokenBudget: 10 });

    expect(report.warnings.some((w) => w.includes('token budget') || w.includes('-token budget'))).toBe(true);
  });

  it('flags disproportionately heavy tools by name, capping the listing at three', () => {
    const heavyTools = Array.from({ length: 4 }, (_, i) =>
      makeTool(`heavy${i}`, {
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(
            Array.from({ length: 50 }, (_, j) => [`f${j}`, { type: 'string', description: `A rather long field description ${j}` }]),
          ),
        } as any,
      }),
    );
    const report = analyzeToolSet(heavyTools, { perToolWarning: 100, tokenBudget: 1e9 });

    const heavyWarning = report.warnings.find((w) => w.includes('exceed 100 tokens'));
    expect(heavyWarning).toBeDefined();
    expect(heavyWarning).toContain('heavy0');
    expect(heavyWarning).toContain('…'); // 4 heavy tools, listing capped at 3
  });

  it('lists all heavy tools without an ellipsis when three or fewer', () => {
    const heavy = makeTool('lone-heavy', {
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 50 }, (_, j) => [`f${j}`, { type: 'string', description: `Long field description ${j}` }]),
        ),
      } as any,
    });
    const report = analyzeToolSet([heavy], { perToolWarning: 100, tokenBudget: 1e9 });

    const warning = report.warnings.find((w) => w.includes('exceed 100 tokens'));
    expect(warning).toContain('lone-heavy');
    expect(warning).not.toContain('…');
  });

  it('honors custom thresholds', () => {
    const tools = [makeTool('a'), makeTool('b'), makeTool('c')];
    const report = analyzeToolSet(tools, { maxRecommendedTools: 2, tokenBudget: 1e9, perToolWarning: 1e9 });

    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain('3 tools');
  });

  it('estimates each tool as estimateToolTokens does', () => {
    const text = 'one "text"\n'.repeat(2000);
    const tools = ['a', 'b', 'c'].map((name) => makeTool(name, { description: 'x "y"', inputSchema: { description: text, title: 'x "y"' } as any }));
    expect(analyzeToolSet(tools).perTool).toEqual(tools.map((tool) => ({ name: tool.name, tokens: estimateToolTokens(tool) })));
  });

  it('handles an empty tool set', () => {
    const report = analyzeToolSet([]);

    expect(report).toEqual({ toolCount: 0, estimatedTokens: 0, perTool: [], warnings: [] });
  });

  it('works end to end with generator output', async () => {
    const spec: any = {
      openapi: '3.0.0',
      info: { title: 'Report API', version: '1.0.0' },
      paths: {
        '/a': { get: { operationId: 'getA', responses: { '200': { description: 'OK' } } } },
        '/b': { get: { operationId: 'getB', responses: { '200': { description: 'OK' } } } },
      },
    };
    const generator = await OpenAPIToolGenerator.fromJSON(spec);
    const report = analyzeToolSet(await generator.generateTools());

    expect(report.toolCount).toBe(2);
    expect(report.estimatedTokens).toBeGreaterThan(0);
    expect(report.warnings).toEqual([]);
  });
});
