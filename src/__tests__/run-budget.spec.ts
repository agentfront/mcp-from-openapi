import { SchemaError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { LEAST_NODES, RunBudget, documentLength, isRunFailure, runBudget, shareRunBudget } from '../run-budget';
import { DEFAULT_MAX_SCHEMA_NODES, SECURE_MAX_TOTAL_SCHEMA_NODES } from '../schema-builder';
import type { McpOpenAPITool } from '../types';

const tool = (extra: Partial<McpOpenAPITool> = {}): McpOpenAPITool => ({
  name: 'get_pet',
  description: '',
  inputSchema: {},
  mapper: [],
  metadata: { path: '/pets', method: 'get' },
  ...extra,
});

/** What `act` throws */
const failureOf = (act: () => unknown): Error => {
  try {
    act();
  } catch (error: unknown) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
};

/** The text all tools may hold with a small `maxTotalSchemaNodes`; repeated text takes no memory until it is read */
const MOST_TEXT = 'x'.repeat(50 * LEAST_NODES);

describe('what all tools of a run hold', () => {
  it('counts every value of their schemas, and ends the run at the first one too many', () => {
    const run = new RunBudget(10);
    // The input schema (3), the output schema (1), the stream item schema (1), the inputs of a workflow (1)
    run.keep(
      tool({
        inputSchema: { type: 'object', properties: {} },
        outputSchema: {},
        metadata: {
          path: '/pets',
          method: 'get',
          responseStream: { statusCode: 200, contentType: 'text/event-stream', itemSchema: {} },
          workflow: { workflowId: 'w', steps: [], inputSchema: {} },
        } as unknown as McpOpenAPITool['metadata'],
      }),
    );
    run.keep(tool({ inputSchema: { required: ['a', 'b'] } }));

    const failure = failureOf(() => run.keep(tool()));
    expect(failure).toBeInstanceOf(SchemaError);
    expect(failure.message).toBe(
      'The generated tools hold more than 10 schema nodes (maxTotalSchemaNodes); generation stops. Filter the ' +
        'operations, lower maxSchemaDepth or maxSchemaNodes, or raise maxTotalSchemaNodes.',
    );
    expect((failure as SchemaError).context).toEqual({ maxTotalSchemaNodes: 10 });
    expect(isRunFailure(failure)).toBe(true);
    expect(isRunFailure(new SchemaError('another'))).toBe(false);
  });

  it.each([
    ['a description in a schema', { inputSchema: { description: MOST_TEXT } }],
    ['the name of a property', { inputSchema: { properties: { [MOST_TEXT]: {} } } }],
    ['a title', { title: MOST_TEXT }],
    ['a tool description', { description: MOST_TEXT }],
    [
      'a declaration',
      { metadata: { path: '/', method: 'get', typescript: { signature: '', declaration: MOST_TEXT } } },
    ],
  ])('counts text: %s', (_, extra) => {
    const run = new RunBudget(1000);
    const failure = failureOf(() => run.keep(tool(extra as Partial<McpOpenAPITool>)) ?? run.keep(tool({ title: 'x' })));
    expect(failure.message).toBe(
      'The generated tools hold more than 150000000 characters of text, which maxTotalSchemaNodes limits too; ' +
        'generation stops. Filter the operations, set maxDescriptionLength, or raise maxTotalSchemaNodes.',
    );
    expect(isRunFailure(failure)).toBe(true);
  });

  it('counts what a tool holds beside its schemas, with a limit that a small maxTotalSchemaNodes leaves as it is', () => {
    const names = new Array<string>(LEAST_NODES - 10).fill('');
    const extra = { metadata: { path: '/pets', method: 'get', tags: names } } as Partial<McpOpenAPITool>;
    const run = new RunBudget(3);
    // The tool, its name, description, mapper and metadata, two texts and the list: 8, and an input schema
    run.keep(tool(extra));
    const failure = failureOf(() => run.keep(tool()));
    expect(failure.message).toBe(
      'The generated tools hold more than 3000000 values, which maxTotalSchemaNodes limits too; generation stops. ' +
        'Filter the operations, lower maxSchemaDepth or maxSchemaNodes, or raise maxTotalSchemaNodes.',
    );
    expect(isRunFailure(failure)).toBe(true);
  });

  it('refuses the text of a tool before more is written from it, and counts it once', () => {
    const run = new RunBudget(1000);
    // Room for the other texts and names of the tool
    const description = MOST_TEXT.slice(200);
    run.hold(description);
    run.hold(description, undefined);
    run.keep(tool({ description }));
    expect(() => run.hold('x'.repeat(200))).toThrow(/more than 150000000 characters/);
  });

  it('counts the text of a tool that was not finished', () => {
    const run = new RunBudget(1000);
    run.hold(MOST_TEXT);
    run.next();
    expect(() => run.hold('x')).toThrow(/more than 150000000 characters/);
  });
});

describe('what making the schemas of a run takes', () => {
  const MOST_WORK = 6 * LEAST_NODES;

  it('counts the nodes of a step that fails like those of one that does not', () => {
    const run = new RunBudget(1);
    const budget = { nodes: 0 };
    const take = (nodes: number) => () => {
      budget.nodes = nodes;
      return 'done';
    };
    expect(run.counting(budget, take(MOST_WORK - 1))).toBe('done');
    const own = new Error('the schema is too large');
    const failing = () => {
      budget.nodes = 1;
      throw own;
    };
    expect(failureOf(() => run.counting(budget, failing))).toBe(own);

    const failure = failureOf(() => run.counting(budget, failing));
    expect(failure.message).toBe(
      'Making the schemas of the tools took more than 18000000 nodes, which maxTotalSchemaNodes limits too; ' +
        'generation stops. Filter the operations, lower maxSchemaDepth or maxSchemaNodes, or raise maxTotalSchemaNodes.',
    );
    expect(isRunFailure(failure)).toBe(true);
  });

  it('follows a limit above the least one', () => {
    const run = new RunBudget(2 * LEAST_NODES);
    expect(run.counting({ nodes: 2 * MOST_WORK }, () => 'done')).toBe('done');
    expect(() => run.counting({ nodes: 1 }, () => 'done')).toThrow(/more than 36000000 nodes/);
  });

  it('is counted by the generator for each conversion, each cut and each client target, also those thrown away', async () => {
    const properties = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`p${i}`, { $ref: '#/components/schemas/B' }]),
    );
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1' },
      paths: {
        '/pets': {
          get: {
            operationId: 'getPet',
            responses: {
              200: {
                description: 'ok',
                content: { 'application/json': { schema: { type: 'object', properties } } },
              },
            },
          },
        },
      },
      components: { schemas: { B: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } } } },
    });
    const steps: number[] = [];
    const { counting } = RunBudget.prototype;
    const spy = jest.spyOn(RunBudget.prototype, 'counting').mockImplementation(function (
      this: RunBudget,
      budget,
      step,
    ) {
      try {
        return counting.call(this, budget, step);
      } finally {
        steps.push(budget.nodes);
      }
    });
    try {
      const work = async (options: object) => {
        steps.length = 0;
        const [made] = await generator.generateTools(options);
        return { steps: [...steps], text: JSON.stringify(made.outputSchema) };
      };
      const whole = await work({});
      // Converted it fits, written out it does not: the cut at depth 10 is thrown away, and a shallower one kept
      const cut = await work({ maxSchemaNodes: 60 });
      expect(whole.text).not.toContain('[Truncated');
      expect(cut.text).toContain('[Truncated');
      expect(cut.steps.length).toBeGreaterThan(whole.steps.length);
      expect(cut.steps).toContain(61);
      const targeted = await work({ target: 'claude' });
      expect(targeted.steps.length).toBeGreaterThan(whole.steps.length);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a run without a limit', () => {
  it('counts nothing', () => {
    const run = new RunBudget(Infinity);
    const unreadable = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('read');
        },
      },
    );
    run.hold(unreadable);
    run.keep(tool({ inputSchema: unreadable }));
    expect(run.counting({ nodes: 1e300 }, () => 'done')).toBe('done');
  });
});

describe('the budget of a run', () => {
  const small = [{ openapi: '3.1.0' }];
  const limitOf = (options: object, secureDefaults: boolean, documents: object[] = small): unknown =>
    runBudget(options, secureDefaults, documents)['maxNodes'];

  it('is a new one for each, unless its options have one', () => {
    const options = { maxTotalSchemaNodes: 5 };
    expect(runBudget(options, false, small)).not.toBe(runBudget(options, false, small));
    const shared = new RunBudget(7);
    shareRunBudget(options, shared);
    expect(runBudget(options, false, small)).toBe(shared);
    expect(runBudget({ ...options }, false, small)).not.toBe(shared);
  });

  it('has the limit of the options, with secureDefaults too', () => {
    for (const secureDefaults of [true, false]) {
      expect(limitOf({ maxTotalSchemaNodes: 7 }, secureDefaults)).toBe(7);
      expect(limitOf({ maxTotalSchemaNodes: Infinity }, secureDefaults)).toBe(Infinity);
    }
  });

  it.each([undefined, null, Number.NaN, 'many', {}, -5, 0])('reads %p as no limit given', (maxTotalSchemaNodes) => {
    expect(limitOf({ maxTotalSchemaNodes }, true)).toBe(SECURE_MAX_TOTAL_SCHEMA_NODES);
    expect(limitOf({ maxTotalSchemaNodes }, false)).toBe(SECURE_MAX_TOTAL_SCHEMA_NODES);
  });

  it('allows more for long documents, all of them together, but not with secureDefaults', () => {
    const long = { openapi: '3.1.0', info: { description: 'x'.repeat(2_000_000) } };
    const one = 6 * documentLength(long);
    expect(one).toBeGreaterThan(SECURE_MAX_TOTAL_SCHEMA_NODES);
    expect(limitOf({}, false, [long])).toBe(one);
    expect(limitOf({}, false, [long, long, small[0]])).toBe(2 * one + 6 * documentLength(small[0]));
    expect(limitOf({}, true, [long])).toBe(SECURE_MAX_TOTAL_SCHEMA_NODES);
  });

  it('allows as many times more as maxSchemaNodes is raised, but not with secureDefaults', () => {
    const maxSchemaNodes = 4 * DEFAULT_MAX_SCHEMA_NODES;
    expect(limitOf({ maxSchemaNodes }, false)).toBe(4 * SECURE_MAX_TOTAL_SCHEMA_NODES);
    expect(limitOf({ maxSchemaNodes }, true)).toBe(SECURE_MAX_TOTAL_SCHEMA_NODES);
    expect(limitOf({ maxSchemaNodes: Infinity }, false)).toBe(Infinity);
    expect(limitOf({ maxSchemaNodes: 10 }, false)).toBe(SECURE_MAX_TOTAL_SCHEMA_NODES);
  });
});

describe('the length of a document', () => {
  it('is about that of its JSON, with what it shares counted once', () => {
    const pet = { type: 'string', maxLength: 5 };
    expect(documentLength(pet)).toBe('"type":"string","maxLength":123'.length);
    expect(documentLength({ a: pet, b: pet, c: [null, true, 'x'] })).toBe(31 + 3 * (4 + 3) + 3 + 3 + 4);
    const loop: Record<string, unknown> = {};
    loop['self'] = loop;
    expect(documentLength(loop)).toBe(10);
  });
});

describe('text that many operations share', () => {
  const words = 'word '.repeat(400_000);
  const documentWith = (operations: number) => ({
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1' },
    paths: Object.fromEntries(
      Array.from({ length: operations }, (_, i) => [
        `/pets/${i}`,
        {
          get: {
            operationId: `get${i}`,
            parameters: [{ name: 'q', in: 'query', schema: { $ref: '#/components/schemas/Q' } }],
            responses: { 204: { description: 'ok' } },
          },
        },
      ]),
    ),
    components: { schemas: { Q: { type: 'string', description: words } } },
  });

  it('ends generation under secureDefaults, and not without', async () => {
    const strict = await OpenAPIToolGenerator.fromJSON(documentWith(251), { secureDefaults: true });
    await expect(strict.generateTools()).rejects.toThrow(/more than 500000000 characters of text/);
    // What the tools hold is what counts
    await expect(strict.generateTools({ maxDescriptionLength: 1000 })).resolves.toHaveLength(251);

    const lenient = await OpenAPIToolGenerator.fromJSON(documentWith(251));
    await expect(lenient.generateTools()).resolves.toHaveLength(251);
  });
});
