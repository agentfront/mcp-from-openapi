/**
 * What `fromArazzo` says of a document that is not right, and how much of one it takes.
 */
import { ArazzoError, fromArazzo, type FromArazzoOptions, type McpOpenAPITool } from '../index';

type Values = Record<string, unknown>;
const info = { title: 'Desk', version: '1.0.0' };
const ok = { '200': { description: 'ok' } };
const desk = (operation: Values = {}, more: Values = {}) => ({
  openapi: '3.2.0',
  info,
  paths: { '/items': { get: { operationId: 'list', responses: ok, ...operation } } },
  ...more,
});
const step = (stepId: string, more: Values = { operationId: 'list' }) => ({ stepId, ...more });
const document = (...workflows: Values[]) => ({
  arazzo: '1.0.1',
  info,
  sourceDescriptions: [
    { name: 'desk', url: './desk.json', type: 'openapi' },
    { name: 'other', url: './other.yaml', type: 'arazzo' },
  ],
  workflows,
});
const convert = (arazzo: object, source: object = desk(), options: Partial<FromArazzoOptions> = {}): Promise<McpOpenAPITool[]> =>
  fromArazzo(arazzo as never, { sources: { desk: source as never }, ...options });
const refusal = async (promise: Promise<unknown>): Promise<ArazzoError> => {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ArazzoError);
  return error as ArazzoError;
};

describe('fromArazzo and a field that holds something else', () => {
  it.each<[string, Values, string, string]>([
    ['an operationId that is a number', { operationId: 7 }, '/workflows/0/steps/0/operationId', '"operationId" must be a string, found 7'],
    ['an operationPath that is null', { operationPath: null }, '/workflows/0/steps/0/operationPath', '"operationPath" must be a string, found null'],
    ['a workflowId that is a list', { workflowId: ['a'] }, '/workflows/0/steps/0/workflowId', '"workflowId" must be a string, found an array'],
    ['a description that is an object', { operationId: 'list', description: {} }, '/workflows/0/steps/0/description', '"description" must be a string, found an object'],
    [
      'the target of an action',
      { operationId: 'list', onSuccess: [{ name: 'next', type: 'goto', stepId: 7 }] },
      '/workflows/0/steps/0/onSuccess/0/stepId',
      '"stepId" must be a string, found 7',
    ],
    [
      'the media type of a body',
      { operationId: 'list', requestBody: { contentType: 7 } },
      '/workflows/0/steps/0/requestBody/contentType',
      '"contentType" must be a string, found 7',
    ],
    [
      'the type of an action',
      { operationId: 'list', onSuccess: [{ name: 'next', type: { toString: 1 } }] },
      '/workflows/0/steps/0/onSuccess/0',
      'Invalid success-action type an object (allowed: end, goto)',
    ],
  ])('names %s', async (_, fields, path, message) => {
    const error = await refusal(convert(document({ workflowId: 'w', steps: [step('s', fields)] })));
    expect([error.path, error.message]).toEqual([path, message]);
  });

  it('refuses a summary that is no text, and reads an empty one as none', async () => {
    const error = await refusal(convert(document({ workflowId: 'w', summary: 7, steps: [step('s')] })));
    expect(error.message).toBe('"summary" must be a string, found 7');

    const steps = [step('s', { operationId: 'list', description: null })];
    const [tool] = await convert(document({ workflowId: 'w', summary: null, description: null, steps }));
    expect(tool).not.toHaveProperty('title');
    expect(tool.description).toBe('Arazzo workflow: w');
    expect(tool.metadata.workflow!.steps[0]).not.toHaveProperty('description');
  });
});

describe('fromArazzo and what an error quotes', () => {
  it('cuts long texts, and writes what a terminal obeys as an escape', async () => {
    const long = `$nothing.${'x'.repeat(5000)}`;
    const cut = await refusal(convert(document({ workflowId: 'w', steps: [step('s')], outputs: { all: long } })));
    expect(cut.message).toBe(`Invalid runtime expression "${long.slice(0, 1024)}..."`);
    expect(cut.context).toEqual({ path: '/workflows/0/outputs/all', expression: `${long.slice(0, 256)}...` });

    const escaped = await refusal(convert(document({ workflowId: 'w', steps: [step('s')], outputs: { 'a\u001bb': '$url' } })));
    expect(escaped.message).toBe('Invalid output name "a\\u001bb"');
    expect(escaped.path).toBe('/workflows/0/outputs/a\\u001bb');
  });

  it('lists some of the workflows of a long cycle', async () => {
    const steps = [step('s')];
    const chain = Array.from({ length: 25 }, (_, i) => ({ workflowId: `w${i}`, dependsOn: [`w${(i + 1) % 25}`], steps }));
    const { message } = await refusal(convert(document(...chain)));
    expect(message).toBe('Cyclic dependsOn chain: w0 -> w1 -> w2 -> w3 -> w4 -> w5 -> w6 -> w7 -> w8 -> w9 -> (15 more) -> w0');
  });

  it('keeps some of the places of an operationId that many operations have', async () => {
    const paths = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`/p${i}`, { get: { operationId: 'list', responses: ok } }]));
    const { context } = await refusal(convert(document({ workflowId: 'w', steps: [step('s')] }), desk({}, { paths })));
    expect(context!['hits']).toHaveLength(20);
  });
});

describe('fromArazzo and where a workflow goes', () => {
  const goto = (more: Values) => step('s', { operationId: 'list', onSuccess: [{ name: 'next', type: 'goto', ...more }] });

  it.each<[Values, string]>([
    [{ stepId: 'none' }, 'The action goes to step "none", which the workflow does not have'],
    [{ workflowId: 'none' }, 'The action goes to unknown workflow "none"'],
    [{ workflowId: '$inputs.next' }, 'The workflow "$inputs.next" an action goes to must be one of a declared source ($sourceDescriptions.<name>.<workflowId>)'],
    [{ workflowId: '$sourceDescriptions.none.w' }, 'The workflow "$sourceDescriptions.none.w" an action goes to must be one of a declared source ($sourceDescriptions.<name>.<workflowId>)'],
  ])('refuses an action that goes to %j', async (target, message) => {
    const error = await refusal(convert(document({ workflowId: 'w', steps: [goto(target)] })));
    expect([error.path, error.message]).toEqual(['/workflows/0/steps/0/onSuccess/0', message]);
  });

  it('takes one that goes to a step or a workflow that is there, or to a workflow of another document', async () => {
    const steps = [goto({ stepId: 'last' }), { ...goto({ workflowId: 'w' }), stepId: 't' }, { ...goto({ workflowId: '$sourceDescriptions.other.w' }), stepId: 'last' }];
    const [tool] = await convert(document({ workflowId: 'w', steps }));
    expect(tool.metadata.workflow!.steps.map(({ onSuccess }) => onSuccess![0].stepId ?? onSuccess![0].workflowId)).toEqual([
      'last',
      'w',
      '$sourceDescriptions.other.w',
    ]);
  });

  it('refuses a workflow that waits for one which runs it', async () => {
    const waits = { workflowId: 'a', dependsOn: ['b'], steps: [step('s')] };
    const runs = { workflowId: 'b', steps: [step('s', { workflowId: 'a' })] };
    const { message, path } = await refusal(convert(document(waits, runs)));
    expect([path, message]).toEqual(['/workflows', 'Cyclic dependsOn and workflow steps: a -> b -> a']);
  });
});

describe('fromArazzo and how much a document holds', () => {
  it('keeps an input that is named __proto__, with maxProperties too', async () => {
    const properties = JSON.parse('{"__proto__":{"type":"string"},"visible":{"type":"integer"}}');
    const arazzo = document({ workflowId: 'w', inputs: { type: 'object', properties }, steps: [step('s')] });
    for (const generateOptions of [{}, { maxProperties: 5 }]) {
      const [{ inputSchema }] = await convert(arazzo, desk(), { generateOptions });
      expect(Object.entries(inputSchema.properties!)).toEqual([
        ['__proto__', { type: 'string' }],
        ['visible', { type: 'integer' }],
      ]);
    }
  });

  it('names each credential once, however many steps ask for it', async () => {
    const components = { securitySchemes: { login: { type: 'http', scheme: 'bearer' }, key: { type: 'apiKey', in: 'header', name: 'X-Key' } } };
    const paths = {
      '/a': { get: { operationId: 'a', security: [{ login: [] }], responses: ok } },
      '/b': { get: { operationId: 'b', security: [{ login: [] }, { key: [] }], responses: ok } },
    };
    const steps = ['a', 'b', 'a'].map((operationId, i) => step(`s${i}`, { operationId }));
    const [tool] = await convert(document({ workflowId: 'w', steps }), desk({}, { paths, components }));
    expect(tool.metadata.security!.map(({ scheme }) => scheme)).toEqual(['login', 'key']);
  });

  it('counts the operation of each step of a workflow', async () => {
    const properties = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`p${i}`, { type: 'string' }]));
    const source = desk({ responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties } } } } } });
    const stepsOf = (length: number) => document({ workflowId: 'w', steps: Array.from({ length }, (_, i) => step(`s${i}`)) });
    await expect(convert(stepsOf(500), source)).resolves.toHaveLength(1);
    const { message } = await refusal(convert(stepsOf(1500), source));
    expect(message).toMatch(/^Failed to build workflow "w": The generated tools hold more than 10000000 values/);
    await expect(convert(stepsOf(1500), source, { generateOptions: { maxTotalSchemaNodes: Infinity } })).resolves.toHaveLength(1);
  });

  it('refuses sources with more operations than any real one has', async () => {
    const additionalOperations = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`M${i}`, { operationId: `o${i}` }]));
    const paths = Object.fromEntries(Array.from({ length: 251 }, (_, i) => [`/p${i}`, { $ref: '#/components/pathItems/Shared' }]));
    const source = desk({}, { paths: { ...paths, ...desk().paths }, components: { pathItems: { Shared: { additionalOperations } } } });
    const { message, path } = await refusal(convert(document({ workflowId: 'w', steps: [step('s')] }), source));
    expect(path).toBe('/sourceDescriptions/0');
    expect(message).toBe(
      'The sources have more than 100000 operations, counted at each path that has them through a $ref: source "desk" goes past that',
    );
  });

  it('gives the generators of raw sources the loading limits', async () => {
    const source = desk({ responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: 'https://desk.example/item.json' } } } } } });
    const arazzo = document({ workflowId: 'w', steps: [step('s')] });
    await expect(convert(arazzo, source, { loadOptions: { secureDefaults: true } })).resolves.toHaveLength(1);
    const { message } = await refusal(convert(arazzo, source, { loadOptions: { refResolution: { allowedHosts: ['other.example'] } } }));
    expect(message).toContain('desk.example');
  });
});
