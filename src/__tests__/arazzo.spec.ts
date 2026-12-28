/** Tests for fromArazzo() and Arazzo runtime-expression parsing */
import { fromArazzo } from '../arazzo';
import { collectPayloadExpressions, parseExpressionValue, parseRuntimeExpression } from '../arazzo-expressions';
import { ArazzoError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import { RunBudget } from '../run-budget';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'yaml';
import type { OperationStepIR, NestedWorkflowStepIR } from '../arazzo-types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const petstoreDoc = (): any => ({
  openapi: '3.0.0',
  info: { title: 'Pets', version: '1.0.0' },
  servers: [{ url: 'https://pets.example.com' }],
  components: { securitySchemes: { petAuth: { type: 'http', scheme: 'bearer' } } },
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
              },
            },
          },
        },
      },
      post: {
        operationId: 'createPet',
        security: [{ petAuth: [] }],
        requestBody: {
          content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } } },
        },
        responses: { '201': { description: 'Created' } },
      },
    },
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    owner: { type: 'object', properties: { email: { type: 'string' } } },
                    photos: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' } } } },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

const ordersDoc = (): any => ({
  openapi: '3.0.0',
  info: { title: 'Orders', version: '1.0.0' },
  paths: {
    '/orders/{id}': {
      get: {
        operationId: 'getOrder',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/shared': { get: { operationId: 'sharedOp', responses: { '200': { description: 'OK' } } } },
  },
});

// sharedOp exists in both sources for ambiguity tests
const petstoreWithShared = (): any => {
  const doc = petstoreDoc();
  doc.paths['/shared'] = { get: { operationId: 'sharedOp', responses: { '200': { description: 'OK' } } } };
  return doc;
};

const arazzoWith = (workflows: any[], extra: any = {}): any => ({
  arazzo: '1.0.0',
  info: { title: 'Flows', version: '1.0.0' },
  sourceDescriptions: [
    { name: 'pets', url: 'https://x/pets.json' },
    { name: 'orders', url: 'https://x/orders.json' },
  ],
  workflows,
  ...extra,
});

const simpleWorkflow = (overrides: any = {}): any => ({
  workflowId: 'getPetFlow',
  summary: 'Get a pet',
  description: 'Fetch one pet by id.',
  inputs: { type: 'object', properties: { petId: { type: 'string' } }, required: ['petId'] },
  steps: [
    {
      stepId: 'fetch',
      operationId: 'getPet',
      parameters: [{ name: 'petId', in: 'path', value: '$inputs.petId' }],
      outputs: { pet: '$response.body' },
    },
  ],
  outputs: { pet: '$steps.fetch.outputs.pet' },
  ...overrides,
});

const sources = () => ({ pets: petstoreDoc(), orders: ordersDoc() });

const expectArazzoError = async (promise: Promise<unknown>, match: RegExp, path?: string): Promise<void> => {
  await expect(promise).rejects.toThrow(ArazzoError);
  await promise.catch((error: ArazzoError) => {
    expect(error.message).toMatch(match);
    if (path !== undefined) {
      expect(error.path).toBe(path);
    }
  });
};

describe('parseRuntimeExpression', () => {
  it('parses every expression root structurally', () => {
    expect(parseRuntimeExpression('$url')).toEqual({ type: 'url', raw: '$url', path: [] });
    expect(parseRuntimeExpression('$method')).toEqual({ type: 'method', raw: '$method', path: [] });
    expect(parseRuntimeExpression('$statusCode')).toEqual({ type: 'statusCode', raw: '$statusCode', path: [] });
    expect(parseRuntimeExpression('$request.header.Accept')).toEqual({
      type: 'request',
      raw: '$request.header.Accept',
      path: [],
      source: 'header',
      name: 'Accept',
    });
    expect(parseRuntimeExpression('$request.query.limit')).toEqual({
      type: 'request',
      raw: '$request.query.limit',
      path: [],
      source: 'query',
      name: 'limit',
    });
    expect(parseRuntimeExpression('$request.path.petId')).toEqual({
      type: 'request',
      raw: '$request.path.petId',
      path: [],
      source: 'path',
      name: 'petId',
    });
    expect(parseRuntimeExpression('$response.body')).toEqual({ type: 'response', raw: '$response.body', path: [], source: 'body' });
    expect(parseRuntimeExpression('$response.body#/a~1b/0')).toEqual({
      type: 'response',
      raw: '$response.body#/a~1b/0',
      path: [],
      source: 'body',
      pointer: '/a~1b/0',
    });
    expect(parseRuntimeExpression('$response.body#')).toEqual({
      type: 'response',
      raw: '$response.body#',
      path: [],
      source: 'body',
      pointer: '',
    });
    expect(parseRuntimeExpression('$inputs.petId')).toEqual({ type: 'inputs', raw: '$inputs.petId', path: ['petId'] });
    expect(parseRuntimeExpression('$outputs.result')).toEqual({ type: 'outputs', raw: '$outputs.result', path: ['result'] });
    expect(parseRuntimeExpression('$steps.s1.outputs.id')).toEqual({
      type: 'steps',
      raw: '$steps.s1.outputs.id',
      path: ['s1', 'outputs', 'id'],
    });
    expect(parseRuntimeExpression('$workflows.w1.outputs.x')).toEqual({
      type: 'workflows',
      raw: '$workflows.w1.outputs.x',
      path: ['w1', 'outputs', 'x'],
    });
    expect(parseRuntimeExpression('$sourceDescriptions.pets.url')).toEqual({
      type: 'sourceDescriptions',
      raw: '$sourceDescriptions.pets.url',
      path: ['pets', 'url'],
    });
    expect(parseRuntimeExpression('$components.parameters.page')).toEqual({
      type: 'components',
      raw: '$components.parameters.page',
      path: ['parameters', 'page'],
    });
  });

  it('rejects malformed expressions with the document path attached', () => {
    for (const bad of ['$urlx', '$url.extra', '$respons.body', '$request.body#x', '$request.cookie.x', '$steps.', '$steps..x', '$steps.a b', '$request.header.', '$request.header.bad name', '$request.query.', '', 'plain', '$']) {
      expect(() => parseRuntimeExpression(bad, '/at')).toThrow(ArazzoError);
    }
    try {
      parseRuntimeExpression('$steps.', '/workflows/0/outputs/x');
    } catch (error) {
      expect((error as ArazzoError).path).toBe('/workflows/0/outputs/x');
    }
  });
});

describe('parseExpressionValue', () => {
  it('classifies literals, expressions, and templates', () => {
    expect(parseExpressionValue(42)).toEqual({ kind: 'literal', value: 42 });
    expect(parseExpressionValue(null)).toEqual({ kind: 'literal', value: null });
    expect(parseExpressionValue('plain')).toEqual({ kind: 'literal', value: 'plain' });
    expect(parseExpressionValue('$50')).toEqual({ kind: 'literal', value: '$50' });
    expect(parseExpressionValue('has { braces } but no dollar')).toEqual({
      kind: 'literal',
      value: 'has { braces } but no dollar',
    });
    expect(parseExpressionValue('$inputs.a')).toEqual({
      kind: 'expression',
      expression: { type: 'inputs', raw: '$inputs.a', path: ['a'] },
    });
    const template = parseExpressionValue('Bearer {$inputs.token} end');
    expect(template).toEqual({
      kind: 'template',
      raw: 'Bearer {$inputs.token} end',
      parts: ['Bearer ', { type: 'inputs', raw: '$inputs.token', path: ['token'] }, ' end'],
    });
    const backToBack = parseExpressionValue('{$inputs.a}{$inputs.b}');
    expect((backToBack as any).parts).toHaveLength(2);
  });

  it('rejects known-root strings that fail to parse and unterminated templates', () => {
    expect(() => parseExpressionValue('$inputs.')).toThrow(ArazzoError);
    expect(() => parseExpressionValue('x {$inputs.a')).toThrow(ArazzoError);
  });
});

describe('collectPayloadExpressions', () => {
  it('locates expressions by RFC 6901 pointer with escaped keys', () => {
    const payload = {
      'a/b': '$inputs.slash',
      'c~d': { deep: 'Bearer {$inputs.token}' },
      list: ['plain', '$statusCode'],
      literal: '$50',
      count: 3,
    };
    const found = collectPayloadExpressions(payload);
    expect(found.map((f) => f.pointer)).toEqual(['/a~1b', '/c~0d/deep', '/list/1']);
  });

  it('reads a payload of any depth, in the order it is written, and one that holds itself', () => {
    let nested: unknown = ['$inputs.a', { b: '$inputs.b' }, '$inputs.c'];
    for (let level = 0; level < 20_000; level++) nested = [nested];
    const found = collectPayloadExpressions(nested).map((f) => f.pointer.replace(/^(\/0){20000}/, ''));
    expect(found).toEqual(['/0', '/1/b', '/2']);

    const loop: unknown[] = ['$inputs.a'];
    loop.push(loop);
    expect(collectPayloadExpressions(loop)).toHaveLength(1);
  });

  it('treats a whole-string payload as pointer ""', () => {
    const found = collectPayloadExpressions('$inputs.body');
    expect(found).toEqual([
      { pointer: '', value: { kind: 'expression', expression: { type: 'inputs', raw: '$inputs.body', path: ['body'] } } },
    ]);
    expect(collectPayloadExpressions(undefined)).toEqual([]);
    expect(collectPayloadExpressions(7)).toEqual([]);
  });
});

describe('fromArazzo happy path', () => {
  it('builds one consolidated tool per workflow with an executor-ready IR', async () => {
    const tools = await fromArazzo(arazzoWith([simpleWorkflow()]), { sources: sources() });
    expect(tools).toHaveLength(1);
    const tool = tools[0];

    expect(tool.name).toBe('getPetFlow');
    expect(tool.title).toBe('Get a pet');
    expect(tool.description).toBe('Get a pet\n\nFetch one pet by id.');
    expect(tool.mapper).toEqual([]);
    expect(tool.metadata.path).toBe('arazzo:getPetFlow');
    expect(tool.metadata.method).toBe('post');
    expect(tool.metadata.operationId).toBe('getPetFlow');
    expect((tool.inputSchema as any).properties.petId).toEqual({ type: 'string' });

    const ir = tool.metadata.workflow!;
    expect(ir.arazzoVersion).toBe('1.0.0');
    expect(ir.workflowId).toBe('getPetFlow');
    expect(ir.steps).toHaveLength(1);
    const step = ir.steps[0] as OperationStepIR;
    expect(step.kind).toBe('operation');
    expect(step.source).toBe('pets');
    expect(step.path).toBe('/pets/{petId}');
    expect(step.method).toBe('get');
    expect(step.operationId).toBe('getPet');
    expect(step.parameters).toEqual([
      { name: 'petId', in: 'path', value: { kind: 'expression', expression: { type: 'inputs', raw: '$inputs.petId', path: ['petId'] } } },
    ]);
    expect(step.outputs?.pet).toEqual({ type: 'response', raw: '$response.body', path: [], source: 'body' });

    // Embedded operation essentials match a direct generateTool call
    const generator = await OpenAPIToolGenerator.fromJSON(petstoreDoc());
    const direct = await generator.generateTool('/pets/{petId}', 'get');
    expect(step.operation.inputSchema).toEqual(direct.inputSchema);
    expect(step.operation.mapper).toEqual(direct.mapper);
    expect(step.operation.outputSchema).toEqual(direct.outputSchema);
    expect(step.operation.servers).toEqual(direct.metadata.servers);

    // Output schema derived from the chased step output ($response.body)
    const outProps = (tool.outputSchema as any).properties;
    expect(outProps.pet.description).toBe('Arazzo output: $steps.fetch.outputs.pet');
    expect(outProps.pet.properties.id).toEqual({ type: 'string' });

    // Read-only workflow (single GET) gets safe annotations
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it('accepts YAML input and produces output identical to the object form', async () => {
    const doc = arazzoWith([simpleWorkflow()]);
    const fromObject = await fromArazzo(doc, { sources: sources() });
    const fromYaml = await fromArazzo(yaml.stringify(doc), { sources: sources() });
    expect(fromYaml).toEqual(fromObject);
  });

  it('is deterministic, document-ordered, and JSON-serializable', async () => {
    const second = simpleWorkflow({ workflowId: 'zeta', outputs: undefined, steps: [{ stepId: 's', operationId: 'listPets' }] });
    const doc = arazzoWith([simpleWorkflow({ workflowId: 'omega' }), second]);
    const first = await fromArazzo(doc, { sources: sources() });
    const again = await fromArazzo(doc, { sources: sources() });
    expect(first.map((t) => t.name)).toEqual(['omega', 'zeta']);
    expect(again).toEqual(first);
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
  });

  it('accepts pre-built generators and normalizes workflow inputs (nullable)', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(petstoreDoc());
    const workflow = simpleWorkflow({
      inputs: { type: 'object', properties: { petId: { type: 'string', nullable: true } }, required: ['petId'] },
      outputs: undefined,
    });
    const [tool] = await fromArazzo(arazzoWith([workflow]), { sources: { pets: generator } });
    expect((tool.inputSchema as any).properties.petId).toEqual({ type: ['string', 'null'] });
    expect(tool.outputSchema).toBeUndefined();
  });

  it('defaults the input schema when the workflow declares no inputs', async () => {
    const workflow = simpleWorkflow({ inputs: undefined, outputs: undefined });
    workflow.steps[0].parameters = [{ name: 'petId', in: 'path', value: 'fixed' }];
    const [tool] = await fromArazzo(arazzoWith([workflow]), { sources: sources() });
    expect(tool.inputSchema).toEqual({ type: 'object', properties: {} });
    expect(tool.metadata.workflow!.inputSchema).toBeUndefined();
  });

  it('omits annotations for mixed-method and nested-workflow flows and unions security', async () => {
    const mixed = arazzoWith([
      simpleWorkflow({
        workflowId: 'mixed',
        outputs: undefined,
        steps: [
          { stepId: 'a', operationId: 'getPet', parameters: [{ name: 'petId', in: 'path', value: 'x' }] },
          { stepId: 'b', operationId: 'createPet' },
          { stepId: 'b2', operationId: 'createPet' },
        ],
      }),
      simpleWorkflow({ workflowId: 'nested', outputs: undefined, steps: [{ stepId: 'n', workflowId: 'mixed' }] }),
    ]);
    const tools = await fromArazzo(mixed, { sources: sources() });
    expect(tools[0].annotations).toBeUndefined();
    expect(tools[0].metadata.security).toHaveLength(1);
    expect(tools[0].metadata.security![0]).toMatchObject({ scheme: 'petAuth', type: 'http', httpScheme: 'bearer' });
    expect(tools[1].annotations).toBeUndefined();
    expect(tools[1].metadata.security).toBeUndefined();
    const nestedStep = tools[1].metadata.workflow!.steps[0] as NestedWorkflowStepIR;
    expect(nestedStep).toEqual({ kind: 'workflow', workflowId: 'mixed', stepId: 'n' });
  });

  it('dedupes tool names that normalize identically', async () => {
    const doc = arazzoWith([
      simpleWorkflow({ workflowId: 'flow', outputs: undefined }),
      simpleWorkflow({ workflowId: '_flow', outputs: undefined }),
    ]);
    const tools = await fromArazzo(doc, { sources: sources() });
    expect(tools[0].name).toBe('flow');
    expect(tools[1].name).toMatch(/^flow_[0-9a-f]{8}$/);
  });

  it('applies generateOptions to consolidated and embedded schemas including type signatures', async () => {
    const workflow = simpleWorkflow();
    const [tool] = await fromArazzo(arazzoWith([workflow]), {
      sources: sources(),
      generateOptions: { target: 'gemini', stripExamples: true, emitTypeSignatures: true, maxSchemaDepth: 4 },
    });
    expect(tool.metadata.typescript?.signature).toContain('petId: string');
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    // gemini target inlines/normalizes — embedded schema equals a direct call with the same options
    const generator = await OpenAPIToolGenerator.fromJSON(petstoreDoc());
    const direct = await generator.generateTool('/pets/{petId}', 'get', {
      target: 'gemini',
      stripExamples: true,
      emitTypeSignatures: true,
      maxSchemaDepth: 4,
    });
    expect(step.operation.inputSchema).toEqual(direct.inputSchema);
  });
});

describe('fromArazzo schema node budget', () => {
  it('applies maxSchemaNodes to the consolidated workflow input schema', async () => {
    const properties: Record<string, unknown> = { petId: { type: 'string' } };
    for (let i = 0; i < 60; i++) properties[`extra${i}`] = { type: 'string' };
    const doc = arazzoWith([simpleWorkflow({ inputs: { type: 'object', properties, required: ['petId'] } })]);

    const [tool] = await fromArazzo(doc, { sources: sources() });
    expect(Object.keys(tool.inputSchema.properties!)).toHaveLength(61);
    // The step's own schemas fit the budget — only the wide workflow input exceeds it
    const small = arazzoWith([simpleWorkflow()]);
    await expect(fromArazzo(small, { sources: sources(), generateOptions: { maxSchemaNodes: 40 } })).resolves.toHaveLength(1);
    // Not even depth 1 fits: the workflow fails, and nothing is reported
    const onDiagnostic = jest.fn();
    await expectArazzoError(
      fromArazzo(doc, { sources: sources(), generateOptions: { maxSchemaNodes: 40 }, onDiagnostic }),
      /^Failed to build workflow "getPetFlow": its input schema exceeds the node budget of 40 \(maxSchemaNodes\) even cut at depth 1 \(maxSchemaDepth 10 was tried first\)/,
      '/workflows/0',
    );
    expect(onDiagnostic).not.toHaveBeenCalled();
  });

  /** An inline object schema `levels` deep with three properties per level */
  const tree = (levels: number): any =>
    levels === 0
      ? { type: 'string' }
      : { type: 'object', properties: { a: tree(levels - 1), b: tree(levels - 1), c: tree(levels - 1) } };

  /** The workflow with a deep `filter` input, which its outputs return as well */
  const deepWorkflow = () =>
    simpleWorkflow({
      inputs: { type: 'object', properties: { petId: { type: 'string' }, filter: tree(9) }, required: ['petId'] },
      outputs: { pet: '$steps.fetch.outputs.pet', filter: '$inputs.filter' },
    });

  it('cuts a workflow schema over maxSchemaNodes at the deepest depth that fits, and reports it', async () => {
    const findings: Array<[unknown, string | undefined]> = [];
    const [tool] = await fromArazzo(arazzoWith([deepWorkflow()]), {
      sources: sources(),
      generateOptions: { maxSchemaNodes: 3000 },
      onDiagnostic: (diagnostic, source) => findings.push([diagnostic, source]),
    });

    const message = (what: string, depth: number) =>
      `Workflow "getPetFlow": its ${what} exceeds the node budget of 3000 (maxSchemaNodes) at maxSchemaDepth 10, ` +
      `so it is cut at depth ${depth}; raise maxSchemaNodes to keep more of it`;
    expect(findings).toEqual([
      [{ severity: 'warning', code: 'SCHEMA_DEPTH_REDUCED', message: message('input schema', 6), path: '/workflows/0/inputs' }, undefined],
      [{ severity: 'warning', code: 'SCHEMA_DEPTH_REDUCED', message: message('output schema', 6), path: '/workflows/0/outputs' }, undefined],
    ]);
    // Exactly the tool asked for at depth 6, which fits without a finding
    const atSix = jest.fn();
    const [direct] = await fromArazzo(arazzoWith([deepWorkflow()]), {
      sources: sources(),
      generateOptions: { maxSchemaNodes: 3000, maxSchemaDepth: 6 },
      onDiagnostic: atSix,
    });
    expect(tool.inputSchema).toEqual(direct.inputSchema);
    expect(tool.outputSchema).toEqual(direct.outputSchema);
    expect(atSix).not.toHaveBeenCalled();
  });

  it('passes on the diagnostics of the generators it creates for raw sources, a step cut shallower among them', async () => {
    const pets = petstoreDoc();
    pets.paths['/pets/{petId}'].get.responses['200'].content['application/json'].schema = tree(9);
    const findings: Array<[any, string | undefined]> = [];
    await fromArazzo(arazzoWith([simpleWorkflow()]), {
      sources: { pets, orders: ordersDoc() },
      generateOptions: { maxSchemaNodes: 3000 },
      onDiagnostic: (diagnostic, source) => findings.push([diagnostic, source]),
    });

    expect(findings.map(([d, source]) => [d.code, d.path, source])).toEqual([
      // The workflow's output returns the step's response, already cut, so it fits
      ['SCHEMA_DEPTH_REDUCED', '/paths/~1pets~1{petId}/get/responses', 'pets'],
    ]);
    expect(findings[0][0].message).toContain('GET /pets/{petId}: its output schema exceeds');

    // A generator passed in keeps its findings
    const generator = await OpenAPIToolGenerator.fromJSON(pets);
    const onDiagnostic = jest.fn();
    await fromArazzo(arazzoWith([simpleWorkflow()]), {
      sources: { pets: generator, orders: ordersDoc() },
      generateOptions: { maxSchemaNodes: 3000 },
      onDiagnostic,
    });
    expect(onDiagnostic).not.toHaveBeenCalled();
    expect(generator.getDiagnostics().map((d) => d.code)).toEqual(['SCHEMA_DEPTH_REDUCED']);
  });

  it('reports a shared overlay action for each raw source it matches nothing in', async () => {
    const findings: Array<[string, string | undefined]> = [];
    await fromArazzo(arazzoWith([simpleWorkflow()]), {
      sources: sources(),
      loadOptions: {
        overlays: {
          overlay: '1.0.0',
          actions: [{ target: "$.paths['/pets/{petId}'].get", update: { summary: 'Get a pet' } }],
        },
      },
      onDiagnostic: (diagnostic, source) => findings.push([diagnostic.code, source]),
    });

    expect(findings).toEqual([['OVERLAY_TARGET_UNMATCHED', 'orders']]);
  });
});

describe('fromArazzo limits what all tools of a document hold together', () => {
  /** One operation for each workflow, all with the same 200-property response */
  const wideSource = (count: number): any => ({
    openapi: '3.0.3',
    info: { title: 'Wide', version: '1' },
    paths: Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `/r${i}`,
        {
          get: {
            operationId: `op${i}`,
            responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Wide' } } } } },
          },
        },
      ]),
    ),
    components: {
      schemas: {
        Wide: { type: 'object', properties: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`p${i}`, { type: 'string' }])) },
      },
    },
  });
  const workflows = (count: number, overrides: any = {}) =>
    Array.from({ length: count }, (_, i) => ({ workflowId: `w${i}`, steps: [{ stepId: 's', operationId: `op${i}` }], ...overrides }));

  it('the schemas of the steps count, each operation once', async () => {
    const run = (count: number, maxTotalSchemaNodes?: number) =>
      fromArazzo(arazzoWith(workflows(count)), {
        sources: { pets: wideSource(count) },
        generateOptions: { maxTotalSchemaNodes },
      });
    // Each response takes about 400 nodes
    await expect(run(10, 5000)).resolves.toHaveLength(10);
    await expect(run(20)).resolves.toHaveLength(20);
    await expectArazzoError(
      run(20, 5000),
      /^Failed to resolve GET \/r12 from source "pets": The generated tools hold more than 5000 schema nodes \(maxTotalSchemaNodes\)/,
      '/workflows/12/steps/0',
    );

    const same = workflows(20).map((workflow) => ({ ...workflow, steps: [{ stepId: 's', operationId: 'op0' }] }));
    await expect(
      fromArazzo(arazzoWith(same), { sources: { pets: wideSource(1) }, generateOptions: { maxTotalSchemaNodes: 5000 } }),
    ).resolves.toHaveLength(20);
  });

  it('and so do the inputs of the workflows, as the tool and as `metadata.workflow` have them', async () => {
    const inputs = { $ref: '#/components/inputs/Wide' };
    const same = workflows(5, { steps: [{ stepId: 's', operationId: 'op0' }], inputs });
    const document = arazzoWith(same, { components: { inputs: { Wide: wideSource(0).components.schemas.Wide } } });
    const run = (maxTotalSchemaNodes: number) =>
      fromArazzo(document, { sources: { pets: wideSource(1) }, generateOptions: { maxTotalSchemaNodes } });
    // About 400 for the operation, then 800 for each workflow
    await expect(run(5000)).resolves.toHaveLength(5);
    await expectArazzoError(run(3000), /^Failed to build workflow "w3": The generated tools hold more than 3000/, '/workflows/3');
  });

  it('has the limit of secureDefaults when a source was loaded with it', async () => {
    const limits: number[] = [];
    const keep = jest.spyOn(RunBudget.prototype, 'keep').mockImplementation(function (this: RunBudget) {
      limits.push(this['maxNodes']);
    });
    try {
      const document = arazzoWith([simpleWorkflow()]);
      const [pets, strictPets] = await Promise.all([
        OpenAPIToolGenerator.fromJSON(petstoreDoc()),
        OpenAPIToolGenerator.fromJSON(petstoreDoc(), { secureDefaults: true }),
      ]);
      await fromArazzo(document, { sources: { pets } });
      await fromArazzo(document, { sources: { pets: strictPets, orders: ordersDoc() } });
      await fromArazzo(document, { sources: { pets: strictPets }, generateOptions: { maxTotalSchemaNodes: 7 } });
    } finally {
      keep.mockRestore();
    }
    // The tool of the step, then the one of the workflow
    expect(limits).toEqual([10_000_000, 10_000_000, 10_000_000, 10_000_000, 7, 7]);
  });

  it('refuses text that would be written again for a declaration or a client target', async () => {
    const strict = await OpenAPIToolGenerator.fromJSON(petstoreDoc(), { secureDefaults: true });
    const held: unknown[][] = [];
    const hold = jest.spyOn(RunBudget.prototype, 'hold').mockImplementation((...parts) => void held.push(parts));
    try {
      const [tool] = await fromArazzo(arazzoWith([simpleWorkflow()]), {
        sources: { pets: strict },
        generateOptions: { emitTypeSignatures: true, target: 'claude' },
      });
      // Of the workflow: the input and output schema for the target, then all it holds for the declaration
      expect(held.slice(-3)).toEqual([
        [tool.inputSchema],
        [tool.outputSchema],
        [tool.inputSchema, tool.outputSchema, tool.metadata.workflow!.inputSchema],
      ]);
    } finally {
      hold.mockRestore();
    }
  });

  describe('and what they reuse from `components`, which each use copies', () => {
    const using = (count: number, step: any) =>
      Array.from({ length: count }, (_, i) => ({ workflowId: `w${i}`, steps: [{ stepId: 's', operationId: 'getPet', ...step }] }));
    const message =
      /^The parameters and actions reused from "components" hold more than 500000 values, counted for each use \(100 characters of text as one value\)$/;
    const petId = { reference: '$components.parameters.petId' };

    it.each([
      ['values', Array.from({ length: 5000 }, () => 0)],
      ['text', 'x'.repeat(500_000)],
    ])('%s', async (_, value) => {
      const components = { parameters: { petId: { name: 'petId', in: 'path', value } } };
      const run = (count: number) =>
        fromArazzo(arazzoWith(using(count, { parameters: [petId] }), { components }), { sources: sources() });
      await expect(run(90)).resolves.toHaveLength(90);
      await expectArazzoError(run(110), message, '/workflows/99/steps/0/parameters/0');
    });

    it('actions', async () => {
      const criteria = Array.from({ length: 1000 }, () => ({ condition: '$statusCode == 200' }));
      const components = { successActions: { done: { name: 'done', type: 'end', criteria } } };
      const step = { parameters: [{ name: 'petId', in: 'path', value: 1 }], onSuccess: [{ reference: '$components.successActions.done' }] };
      const run = (count: number) => fromArazzo(arazzoWith(using(count, step), { components }), { sources: sources() });
      await expect(run(200)).resolves.toHaveLength(200);
      await expectArazzoError(run(300), message);
    });
  });
});

describe('fromArazzo input parsing errors', () => {
  it('rejects invalid YAML, non-object documents, and null input', async () => {
    await expectArazzoError(fromArazzo('{{{{:::', { sources: {} }), /Failed to parse Arazzo document/);
    await expectArazzoError(fromArazzo('42', { sources: {} }), /must be an object/);
    await expectArazzoError(fromArazzo(null as any, { sources: {} }), /must be an object/);
  });
});

describe('fromArazzo structural validation', () => {
  const base = () => arazzoWith([simpleWorkflow()]);

  const cases: Array<{ label: string; mutate: (doc: any) => void; match: RegExp; path?: string }> = [
    { label: 'bad version', mutate: (d) => (d.arazzo = '2.0.0'), match: /Unsupported arazzo version/, path: '/arazzo' },
    { label: 'missing info title', mutate: (d) => delete d.info.title, match: /"info" requires/, path: '/info' },
    { label: 'empty sourceDescriptions', mutate: (d) => (d.sourceDescriptions = []), match: /non-empty array/, path: '/sourceDescriptions' },
    { label: 'bad source name', mutate: (d) => (d.sourceDescriptions[0].name = 'has space'), match: /matching \[A-Za-z0-9_-\]\+/ },
    { label: 'missing source url', mutate: (d) => delete d.sourceDescriptions[0].url, match: /requires a string "url"/ },
    { label: 'bad source type', mutate: (d) => (d.sourceDescriptions[0].type = 'graphql'), match: /invalid type/ },
    { label: 'duplicate source names', mutate: (d) => (d.sourceDescriptions[1].name = 'pets'), match: /Duplicate source description name/ },
    { label: 'empty workflows', mutate: (d) => (d.workflows = []), match: /"workflows" must be a non-empty array/ },
    { label: 'bad workflowId', mutate: (d) => (d.workflows[0].workflowId = 'no good'), match: /workflowId/ },
    { label: 'empty steps', mutate: (d) => (d.workflows[0].steps = []), match: /non-empty "steps"/ },
    { label: 'bad stepId', mutate: (d) => (d.workflows[0].steps[0].stepId = ''), match: /stepId/ },
    { label: 'two step kinds', mutate: (d) => (d.workflows[0].steps[0].workflowId = 'x'), match: /exactly one of/ },
    { label: 'zero step kinds', mutate: (d) => delete d.workflows[0].steps[0].operationId, match: /exactly one of/ },
    { label: 'parameters not array', mutate: (d) => (d.workflows[0].steps[0].parameters = 'nope'), match: /must be an array/ },
    { label: 'parameter not object', mutate: (d) => (d.workflows[0].steps[0].parameters = [7]), match: /Parameter must be an object/ },
    { label: 'parameter missing name', mutate: (d) => (d.workflows[0].steps[0].parameters = [{ value: 1 }]), match: /non-empty string "name"/ },
    { label: 'parameter missing value', mutate: (d) => (d.workflows[0].steps[0].parameters = [{ name: 'a', in: 'query' }]), match: /requires a "value"/ },
    { label: 'bad parameter location', mutate: (d) => (d.workflows[0].steps[0].parameters = [{ name: 'a', in: 'body', value: 1 }]), match: /Invalid parameter location/ },
    { label: 'operation param missing in', mutate: (d) => (d.workflows[0].steps[0].parameters = [{ name: 'a', value: 1 }]), match: /requires "in"/ },
    { label: 'duplicate parameters', mutate: (d) => (d.workflows[0].steps[0].parameters = [{ name: 'a', in: 'query', value: 1 }, { name: 'a', in: 'query', value: 2 }]), match: /Duplicate parameter/ },
    { label: 'criteria not array', mutate: (d) => (d.workflows[0].steps[0].successCriteria = 'x'), match: /must be an array/ },
    { label: 'criterion not object', mutate: (d) => (d.workflows[0].steps[0].successCriteria = [1]), match: /Criterion must be an object/ },
    { label: 'criterion missing condition', mutate: (d) => (d.workflows[0].steps[0].successCriteria = [{}]), match: /non-empty string "condition"/ },
    { label: 'unknown criterion type', mutate: (d) => (d.workflows[0].steps[0].successCriteria = [{ condition: 'x', type: 'fancy' }]), match: /Unknown criterion type/ },
    { label: 'bad criterion type object', mutate: (d) => (d.workflows[0].steps[0].successCriteria = [{ condition: 'x', type: { type: 'jsonpath' } }]), match: /requires "type" \(jsonpath\|xpath\) and "version"/ },
    { label: 'criterion type wrong shape', mutate: (d) => (d.workflows[0].steps[0].successCriteria = [{ condition: 'x', type: 42 }]), match: /must be a string or a Criterion Expression Type Object/ },
    { label: 'typed criterion missing context', mutate: (d) => (d.workflows[0].steps[0].successCriteria = [{ condition: 'x', type: 'regex' }]), match: /requires a "context" expression/ },
    { label: 'actions not array', mutate: (d) => (d.workflows[0].steps[0].onSuccess = 'x'), match: /Actions must be an array/ },
    { label: 'action not object', mutate: (d) => (d.workflows[0].steps[0].onSuccess = [null]), match: /Action must be an object/ },
    { label: 'action missing name', mutate: (d) => (d.workflows[0].steps[0].onSuccess = [{ type: 'end' }]), match: /non-empty string "name"/ },
    { label: 'success action retry', mutate: (d) => (d.workflows[0].steps[0].onSuccess = [{ name: 'r', type: 'retry' }]), match: /Invalid success-action type/ },
    { label: 'goto both targets', mutate: (d) => (d.workflows[0].steps[0].onFailure = [{ name: 'g', type: 'goto', workflowId: 'a', stepId: 'b' }]), match: /exactly one of "workflowId" or "stepId"/ },
    { label: 'goto no target', mutate: (d) => (d.workflows[0].steps[0].onFailure = [{ name: 'g', type: 'goto' }]), match: /exactly one of/ },
    { label: 'end with target', mutate: (d) => (d.workflows[0].steps[0].onSuccess = [{ name: 'e', type: 'end', stepId: 's' }]), match: /must not specify/ },
    { label: 'negative retryAfter', mutate: (d) => (d.workflows[0].steps[0].onFailure = [{ name: 'r', type: 'retry', retryAfter: -1 }]), match: /non-negative number/ },
    { label: 'fractional retryLimit', mutate: (d) => (d.workflows[0].steps[0].onFailure = [{ name: 'r', type: 'retry', retryLimit: 1.5 }]), match: /non-negative integer/ },
    { label: 'bad action criteria', mutate: (d) => (d.workflows[0].steps[0].onFailure = [{ name: 'r', type: 'end', criteria: [{ type: 'simple' }] }]), match: /non-empty string "condition"/ },
    { label: 'outputs not object', mutate: (d) => (d.workflows[0].outputs = ['x']), match: /must be an object/ },
    { label: 'bad output name', mutate: (d) => (d.workflows[0].outputs = { 'no space': '$url' }), match: /Invalid output name/ },
    { label: 'non-string output', mutate: (d) => (d.workflows[0].outputs = { x: 42 }), match: /must be a runtime expression string/ },
    { label: 'workflow param with in on workflow step', mutate: (d) => {
      d.workflows[0].steps[0] = { stepId: 'n', workflowId: 'getPetFlow', parameters: [{ name: 'a', in: 'query', value: 1 }] };
    }, match: /must not specify "in"/ },
  ];

  it.each(cases)('rejects $label', async ({ mutate, match, path }) => {
    const doc = base();
    mutate(doc);
    await expectArazzoError(fromArazzo(doc, { sources: sources() }), match, path);
  });

  it('rejects duplicate workflowIds and stepIds', async () => {
    const dupWf = arazzoWith([simpleWorkflow(), simpleWorkflow()]);
    await expectArazzoError(fromArazzo(dupWf, { sources: sources() }), /Duplicate workflowId/, '/workflows/1');

    const dupStep = base();
    dupStep.workflows[0].steps.push({ ...dupStep.workflows[0].steps[0] });
    await expectArazzoError(fromArazzo(dupStep, { sources: sources() }), /Duplicate stepId/);
  });
});

describe('fromArazzo components resolution', () => {
  it('inlines reusable parameters with value overrides and reusable actions', async () => {
    const doc = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [
            {
              stepId: 'fetch',
              operationId: 'getPet',
              parameters: [{ reference: '$components.parameters.petParam', value: '$inputs.petId' }],
              onFailure: [{ reference: '$components.failureActions.giveUp' }],
            },
          ],
          failureActions: [{ reference: '$components.failureActions.giveUp' }],
        }),
      ],
      {
        components: {
          parameters: { petParam: { name: 'petId', in: 'path', value: 'default' } },
          failureActions: { giveUp: { name: 'giveUp', type: 'retry', retryAfter: 5, retryLimit: 2, criteria: [{ condition: '$statusCode == 503', context: '$statusCode', type: 'regex' }] } },
        },
      },
    );
    const [tool] = await fromArazzo(doc, { sources: sources() });
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step.parameters).toEqual([
      { name: 'petId', in: 'path', value: { kind: 'expression', expression: { type: 'inputs', raw: '$inputs.petId', path: ['petId'] } } },
    ]);
    expect(step.onFailure).toEqual([
      {
        name: 'giveUp',
        kind: 'failure',
        type: 'retry',
        retryAfter: 5,
        retryLimit: 2,
        criteria: [
          { condition: '$statusCode == 503', context: { type: 'statusCode', raw: '$statusCode', path: [] }, type: 'regex' },
        ],
      },
    ]);
    expect(tool.metadata.workflow!.failureActions).toHaveLength(1);
  });

  it('resolves components.inputs $refs so the IR is self-contained', async () => {
    const doc = arazzoWith(
      [
        simpleWorkflow({
          inputs: {
            type: 'object',
            properties: { petId: { $ref: '#/components/inputs/petIdInput' } },
            required: ['petId'],
          },
          outputs: undefined,
        }),
      ],
      { components: { inputs: { petIdInput: { type: 'string', description: 'A pet id' } } } },
    );
    const [tool] = await fromArazzo(doc, { sources: sources() });
    expect((tool.inputSchema as any).properties.petId).toEqual({ type: 'string', description: 'A pet id' });
    expect(JSON.stringify(tool)).not.toContain('$ref');
  });

  it('leaves out the name of an input that is used twice (issue #131)', async () => {
    const address = { type: 'object', properties: { city: { type: 'string' } } };
    const ref = { $ref: '#/components/inputs/address' };
    const doc = arazzoWith(
      [
        simpleWorkflow({
          inputs: { type: 'object', properties: { petId: { type: 'string' }, billing: ref, shipping: ref } },
          outputs: { billing: '$inputs.billing', shipping: '$inputs.shipping' },
        }),
      ],
      { components: { inputs: { address: { $id: 'https://api.example.com/address', $anchor: 'address', ...address } } } },
    );
    const [tool] = await fromArazzo(doc, { sources: sources() });
    expect(tool.inputSchema).toMatchObject({ properties: { billing: address, shipping: address } });
    expect(JSON.stringify([tool.inputSchema, tool.outputSchema])).not.toMatch(/\$id|\$anchor/);
    expect(tool.outputSchema).toMatchObject({ properties: { billing: address, shipping: address } });
  });

  it('leaves a wrong keyword of the inputs out, and reports it once where it was written (issue #115)', async () => {
    const amount = { $ref: '#/components/inputs/amount' };
    const doc = arazzoWith(
      [
        simpleWorkflow({
          inputs: { type: 'object', properties: { petId: { type: 'string', maxLength: '9' }, a: amount, b: amount } },
          outputs: { a: '$inputs.a' },
        }),
      ],
      { components: { inputs: { amount: { type: 'float' } } } },
    );
    const onDiagnostic = jest.fn();
    const [tool] = await fromArazzo(doc, { sources: sources(), onDiagnostic });
    expect(tool.inputSchema).toMatchObject({ properties: { petId: { type: 'string' }, a: {}, b: {} } });
    expect(JSON.stringify([tool.inputSchema, tool.outputSchema])).not.toMatch(/maxLength|float/);
    expect(onDiagnostic.mock.calls.map(([{ code, path }]) => [code, path])).toEqual([
      ['INVALID_SCHEMA', '/workflows/0/inputs/properties/petId/maxLength'],
      ['INVALID_SCHEMA', '/components/inputs/amount/type'],
    ]);
  });

  it('rejects unknown, cyclic, wrong-group, and malformed references', async () => {
    const withInputs = (inputs: any, components: any = {}) =>
      arazzoWith([simpleWorkflow({ inputs, outputs: undefined })], { components });

    await expectArazzoError(
      fromArazzo(withInputs({ $ref: '#/components/inputs/missing' }), { sources: sources() }),
      /Unknown workflow inputs reference/,
    );
    await expectArazzoError(
      fromArazzo(withInputs({ $ref: '#/definitions/x' }), { sources: sources() }),
      /Unsupported \$ref/,
    );
    await expectArazzoError(
      fromArazzo(
        withInputs({ $ref: '#/components/inputs/a' }, { inputs: { a: { $ref: '#/components/inputs/a' } } }),
        { sources: sources() },
      ),
      /Cyclic workflow inputs reference/,
    );

    const badGroup = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 'f', operationId: 'getPet', parameters: [{ reference: '$components.successActions.x' }] }],
      }),
    ]);
    await expectArazzoError(fromArazzo(badGroup, { sources: sources() }), /must point at \$components\.parameters/);

    const unknownRef = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 'f', operationId: 'getPet', parameters: [{ reference: '$components.parameters.nope' }] }],
      }),
    ]);
    await expectArazzoError(fromArazzo(unknownRef, { sources: sources() }), /Unknown reference/);

    const nonString = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 'f', operationId: 'getPet', parameters: [{ reference: 42 }] }],
      }),
    ]);
    await expectArazzoError(fromArazzo(nonString, { sources: sources() }), /"reference" must be a string/);
  });

  it('never resolves inherited or non-object component members', async () => {
    // Without the own-key guard, `$components.parameters.toString` resolves
    // Object.prototype.toString and crashes in the JSON round-trip
    const inherited = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [{ stepId: 'f', operationId: 'getPet', parameters: [{ reference: '$components.parameters.toString' }] }],
        }),
      ],
      { components: { parameters: {} } },
    );
    await expectArazzoError(fromArazzo(inherited, { sources: sources() }), /Unknown reference/);

    const nullish = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [{ stepId: 'f', operationId: 'getPet', parameters: [{ reference: '$components.parameters.gone' }] }],
        }),
      ],
      { components: { parameters: { gone: null } } },
    );
    await expectArazzoError(fromArazzo(nullish, { sources: sources() }), /Unknown reference/);

    // `#/components/inputs/constructor` would resolve the inherited Function
    const inputsRef = (name: string, components: any) =>
      arazzoWith([simpleWorkflow({ inputs: { $ref: `#/components/inputs/${name}` }, outputs: undefined })], {
        components,
      });
    await expectArazzoError(
      fromArazzo(inputsRef('constructor', { inputs: {} }), { sources: sources() }),
      /Unknown workflow inputs reference/,
    );
    await expectArazzoError(
      fromArazzo(inputsRef('prim', { inputs: { prim: 'not-a-schema' } }), { sources: sources() }),
      /Unknown workflow inputs reference/,
    );
  });

  it('re-validates action types resolved from components', async () => {
    const doc = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [
            { stepId: 'f', operationId: 'getPet', onSuccess: [{ reference: '$components.successActions.retryish' }] },
          ],
        }),
      ],
      { components: { successActions: { retryish: { name: 'r', type: 'retry' } } } },
    );
    await expectArazzoError(fromArazzo(doc, { sources: sources() }), /Invalid success-action type "retry"/);
  });
});

describe('fromArazzo source and operation resolution', () => {
  it('rejects unknown options.sources keys and missing used sources', async () => {
    await expectArazzoError(
      fromArazzo(arazzoWith([simpleWorkflow()]), { sources: { ...sources(), extra: petstoreDoc() } }),
      /not a declared source description/,
    );
    await expectArazzoError(
      fromArazzo(arazzoWith([simpleWorkflow()]), { sources: {} }),
      /not found in any supplied source/,
    );
  });

  it('refuses one documentUri for every source, and takes a source loaded with its own', async () => {
    const shared = { documentUri: 'https://example.com/pets/openapi.json' } as never;
    await expectArazzoError(
      fromArazzo(arazzoWith([simpleWorkflow()]), { sources: sources(), loadOptions: shared }),
      /loadOptions\.documentUri would give every source the same URI/,
    );
    const pets = await OpenAPIToolGenerator.fromJSON(petstoreDoc(), {
      documentUri: 'https://example.com/pets/openapi.json',
    });
    const [tool] = await fromArazzo(arazzoWith([simpleWorkflow()]), { sources: { ...sources(), pets } });
    expect(tool).toBeDefined();
  });

  it('rejects steps resolving into arazzo-typed sources', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 'f', operationPath: '{$sourceDescriptions.flows.url}#/paths/~1x/get' }],
      }),
    ]);
    doc.sourceDescriptions.push({ name: 'flows', url: 'https://x/flows.yaml', type: 'arazzo' });
    await expectArazzoError(fromArazzo(doc, { sources: sources() }), /nested Arazzo sources are not supported/);
  });

  it('resolves ambiguous operationIds only with a $sourceDescriptions pin', async () => {
    const both = { pets: petstoreWithShared(), orders: ordersDoc() };
    const ambiguous = arazzoWith([
      simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: 'sharedOp' }] }),
    ]);
    await expectArazzoError(fromArazzo(ambiguous, { sources: both }), /ambiguous across sources/);

    const pinned = arazzoWith([
      simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: '$sourceDescriptions.orders.sharedOp' }] }),
    ]);
    const [tool] = await fromArazzo(pinned, { sources: both });
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step.source).toBe('orders');
    expect(step.operationId).toBe('sharedOp');
  });

  it('rejects bad operationId pins', async () => {
    const shortPin = arazzoWith([
      simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: '$sourceDescriptions.pets' }] }),
    ]);
    await expectArazzoError(fromArazzo(shortPin, { sources: sources() }), /must be \$sourceDescriptions\.<name>\.<operationId>/);

    const missingPin = arazzoWith([
      simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: '$sourceDescriptions.pets.getOrder' }] }),
    ]);
    await expectArazzoError(fromArazzo(missingPin, { sources: sources() }), /not found in source "pets"/);

    const missingSourcePin = arazzoWith([
      simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: '$sourceDescriptions.orders.getOrder' }] }),
    ]);
    await expectArazzoError(fromArazzo(missingSourcePin, { sources: { pets: petstoreDoc() } }), /No document supplied for source "orders"/);
  });

  it('rejects duplicated operationIds inside one source when pinned', async () => {
    const dupDoc = petstoreDoc();
    dupDoc.paths['/pets2'] = { get: { operationId: 'getPet', responses: { '200': { description: 'OK' } } } };
    const pinned = arazzoWith([
      simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: '$sourceDescriptions.pets.getPet' }] }),
    ]);
    await expectArazzoError(fromArazzo(pinned, { sources: { pets: dupDoc, orders: ordersDoc() } }), /duplicated inside source/);
  });

  it('resolves operationPath with pointer escapes', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [
          {
            stepId: 's',
            operationPath: '{$sourceDescriptions.pets.url}#/paths/~1pets~1{petId}/get',
            parameters: [{ name: 'petId', in: 'path', value: 'x' }],
          },
        ],
      }),
    ]);
    const [tool] = await fromArazzo(doc, { sources: sources() });
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step.path).toBe('/pets/{petId}');
    expect(step.method).toBe('get');
    expect(step.operationId).toBeUndefined();
  });

  it('rejects malformed operationPath variants', async () => {
    const mk = (operationPath: string) =>
      arazzoWith([simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationPath }] })]);
    await expectArazzoError(fromArazzo(mk('nobrace#/paths/~1x/get'), { sources: sources() }), /must start with/);
    await expectArazzoError(fromArazzo(mk('{$sourceDescriptions.pets.url#/paths/~1x/get'), { sources: sources() }), /missing "}"/);
    await expectArazzoError(fromArazzo(mk('{$inputs.x}#/paths/~1x/get'), { sources: sources() }), /must reference \$sourceDescriptions/);
    await expectArazzoError(fromArazzo(mk('{$sourceDescriptions.pets.name}#/paths/~1x/get'), { sources: sources() }), /must reference \$sourceDescriptions\.<name>\.url/);
    await expectArazzoError(fromArazzo(mk('{$sourceDescriptions.pets.url}/paths/~1x/get'), { sources: sources() }), /requires a "#\/paths/);
    await expectArazzoError(fromArazzo(mk('{$sourceDescriptions.pets.url}#/definitions/~1x/get'), { sources: sources() }), /shape #\/paths/);
    await expectArazzoError(fromArazzo(mk('{$sourceDescriptions.pets.url}#/paths/~1x'), { sources: sources() }), /shape #\/paths/);
    await expectArazzoError(fromArazzo(mk('{$sourceDescriptions.pets.url}#/paths/~1x/fetch'), { sources: sources() }), /unknown HTTP method/);
  });

  it('wraps generateTool failures with the step path', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 's', operationPath: '{$sourceDescriptions.pets.url}#/paths/~1missing/get' }],
      }),
    ]);
    await expectArazzoError(
      fromArazzo(doc, { sources: sources() }),
      /Failed to resolve GET \/missing from source "pets"/,
      '/workflows/0/steps/0',
    );
  });
});

describe('fromArazzo operations in OpenAPI 3.2 places', () => {
  const responses = { '200': { description: 'OK' } };
  // JSON.parse makes `__proto__` an own key, as in a parsed document
  const itemsDoc = (): any =>
    JSON.parse(`{
      "openapi": "3.2.0",
      "info": { "title": "Items", "version": "1.0.0" },
      "paths": {
        "/search": { "query": { "operationId": "searchItems", "responses": ${JSON.stringify(responses)} } },
        "/items/{id}": {
          "get": { "operationId": "getItem", "responses": ${JSON.stringify(responses)} },
          "additionalOperations": {
            "LINK": { "operationId": "linkItem", "responses": ${JSON.stringify(responses)} },
            "constructor": { "operationId": "ctorItem", "responses": ${JSON.stringify(responses)} },
            "__proto__": { "operationId": "protoItem", "responses": ${JSON.stringify(responses)} }
          }
        },
        "/a~b": {
          "additionalOperations": { "M-SEARCH": { "operationId": "msearch", "responses": ${JSON.stringify(responses)} } }
        }
      }
    }`);
  const fakeTool = (path: string, method: string): any => ({
    name: 'fake',
    description: 'fake',
    inputSchema: { type: 'object', properties: {} },
    mapper: [],
    metadata: { path, method },
  });
  const itemsGenerator = async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(itemsDoc());
    // a stub isolates which operation a step names from generating it; the describe below runs the real generator
    const generateTool = jest
      .spyOn(generator, 'generateTool')
      .mockImplementation(async (path: string, method: string) => fakeTool(path, method));
    return { generator, generateTool };
  };
  const flow = (step: any): any =>
    arazzoWith([simpleWorkflow({ inputs: undefined, outputs: undefined, steps: [{ stepId: 's', ...step }] })]);
  const pointer = (rest: string) => `{$sourceDescriptions.pets.url}#/paths/${rest}`;

  it.each([
    ['searchItems', '/search', 'query'],
    ['linkItem', '/items/{id}', 'LINK'],
    ['ctorItem', '/items/{id}', 'constructor'],
    ['protoItem', '/items/{id}', '__proto__'],
  ])('resolves operationId %s to its path and method as written in the document', async (operationId, path, method) => {
    const { generator, generateTool } = await itemsGenerator();
    const [tool] = await fromArazzo(flow({ operationId }), { sources: { pets: generator } });

    expect(generateTool).toHaveBeenCalledWith(path, method, expect.anything());
    expect(tool.metadata.workflow!.steps[0]).toMatchObject({ path, method, operationId });
  });

  it('does not read operations off a prototype when indexing operationIds', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi: '3.2.0',
      info: { title: 'T', version: '1' },
      paths: { '/p': Object.create({ get: { operationId: 'inherited', responses } }) },
    } as any);

    await expectArazzoError(
      fromArazzo(flow({ operationId: 'inherited' }), { sources: { pets: generator } }),
      /operationId "inherited" not found/,
    );
  });

  it.each([
    [pointer('~1search/query'), '/search', 'query'],
    [pointer('~1search/QUERY'), '/search', 'query'],
    [pointer('~1items~1{id}/additionalOperations/LINK'), '/items/{id}', 'LINK'],
    [pointer('~1items~1{id}/additionalOperations/constructor'), '/items/{id}', 'constructor'],
    [pointer('~1items~1{id}/additionalOperations/__proto__'), '/items/{id}', '__proto__'],
    [pointer('~1a~0b/additionalOperations/M-SEARCH'), '/a~b', 'M-SEARCH'],
  ])('resolves operationPath %s', async (operationPath, path, method) => {
    const { generator, generateTool } = await itemsGenerator();
    const [tool] = await fromArazzo(flow({ operationPath }), { sources: { pets: generator } });

    expect(generateTool).toHaveBeenCalledWith(path, method, expect.anything());
    // the generator is asked for the method exactly as the pointer spells an additional operation
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step).toMatchObject({ path, method });
  });

  it.each([
    // RFC 6901 section 6: the fragment is percent-decoded before it is split and unescaped
    [pointer('~1items~1{id}/additionalOperations/%4CINK'), '/items/{id}', 'LINK'],
    [pointer('~1items~1%7Bid%7D/additionalOperations/LINK'), '/items/{id}', 'LINK'],
    [pointer('%7E1items%7E1{id}/get'), '/items/{id}', 'get'],
    ['{$sourceDescriptions.pets.url}#%2Fpaths%2F~1search%2Fquery', '/search', 'query'],
    [pointer('~1a%7E0b/additionalOperations/M-SEARCH'), '/a~b', 'M-SEARCH'],
  ])('decodes the percent-encoded operationPath %s', async (operationPath, path, method) => {
    const { generator, generateTool } = await itemsGenerator();
    const [tool] = await fromArazzo(flow({ operationPath }), { sources: { pets: generator } });

    expect(generateTool).toHaveBeenCalledWith(path, method, expect.anything());
    expect(tool.metadata.workflow!.steps[0]).toMatchObject({ path, method });
  });

  it('keeps a % that starts no valid escape as written, and finds nothing for an escape that is not UTF-8', async () => {
    const { generator } = await itemsGenerator();
    // `%zz` is not an escape: the path is read as `/50%zz` (which the document does not have)
    await expectArazzoError(
      fromArazzo(flow({ operationPath: pointer('~150%zz/get') }), { sources: { pets: generator } }),
      /Failed to resolve GET \/50%zz from source "pets"/,
    );

    // `%FF` is no UTF-8 sequence: nothing is decoded, so `%4CINK` stays as written (a token, so a method name)
    await expectArazzoError(
      fromArazzo(flow({ operationPath: pointer('~1x%FF/additionalOperations/%4CINK') }), { sources: { pets: generator } }),
      /Failed to resolve %4CINK \/x%FF from source "pets": Operation not found/,
    );
  });

  it.each(['{$sourceDescriptions.pets.url}#', '{$sourceDescriptions.pets.url}#paths', '{$sourceDescriptions.pets.url}/paths'])(
    'still requires a JSON Pointer fragment: %s',
    async (operationPath) => {
      const { generator } = await itemsGenerator();
      await expectArazzoError(
        fromArazzo(flow({ operationPath }), { sources: { pets: generator } }),
        /requires a "#\/paths\/\.\.\." JSON Pointer after the source expression/,
      );
    },
  );

  it.each([
    ['CONNECT', 'a tunnel'],
    ['connect', 'a tunnel'],
    ['GET', 'a fixed field'],
    ['Post', 'a fixed field'],
    ['QUERY', 'a fixed field'],
    ['bad method', 'not a token'],
    ['line\r\nbreak', 'control characters'],
    ['', 'empty'],
  ])('rejects the additionalOperations key %j (%s) as an unknown method', async (key, _why) => {
    const { generator, generateTool } = await itemsGenerator();

    await expectArazzoError(
      fromArazzo(flow({ operationPath: pointer(`~1items~1{id}/additionalOperations/${key}`) }), {
        sources: { pets: generator },
      }),
      /ends in unknown HTTP method ".*" under additionalOperations/,
    );
    expect(generateTool).not.toHaveBeenCalled();
  });

  it('escapes the offending method in the error message', async () => {
    const { generator } = await itemsGenerator();
    const error = await fromArazzo(flow({ operationPath: pointer('~1x/additionalOperations/a\nb') }), {
      sources: { pets: generator },
    }).catch((e: Error) => e);

    expect((error as Error).message).toContain('"a\\nb"');
  });

  it.each(['~1x', '~1x/additionalOperations', '~1x/additionalOperations/LINK/extra', '~1x/extras/LINK', 'x'])(
    'rejects the pointer shape #/paths/%s',
    async (rest) => {
      const { generator } = await itemsGenerator();

      await expectArazzoError(
        fromArazzo(flow({ operationPath: pointer(rest) }), { sources: { pets: generator } }),
        /must have the shape #\/paths\/<path>\/<method> or #\/paths\/<path>\/additionalOperations\/<method>|unknown HTTP method/,
      );
    },
  );

  it('names an additional method as written when generation fails', async () => {
    const { generator, generateTool } = await itemsGenerator();
    generateTool.mockRejectedValue(new Error('no such operation'));

    await expectArazzoError(
      fromArazzo(flow({ operationPath: pointer('~1items~1{id}/additionalOperations/LINK') }), {
        sources: { pets: generator },
      }),
      /Failed to resolve LINK \/items\/\{id\} from source "pets": no such operation/,
    );
  });

  it('treats a query step as read-only and an additional-operation step as not', async () => {
    const { generator } = await itemsGenerator();
    const [safe, unsafe] = await fromArazzo(
      arazzoWith([
        simpleWorkflow({ workflowId: 'safe', inputs: undefined, outputs: undefined, steps: [{ stepId: 's', operationId: 'searchItems' }] }),
        simpleWorkflow({ workflowId: 'unsafe', inputs: undefined, outputs: undefined, steps: [{ stepId: 's', operationId: 'linkItem' }] }),
      ]),
      { sources: { pets: generator } },
    );

    expect(safe.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(unsafe.annotations).toBeUndefined();
  });

  it('keeps a mixed workflow with an additional operation out of the read-only annotations', async () => {
    const { generator } = await itemsGenerator();
    const mixed = simpleWorkflow({
      inputs: undefined,
      outputs: undefined,
      steps: [
        { stepId: 'a', operationId: 'searchItems' },
        { stepId: 'b', operationId: 'linkItem' },
      ],
    });
    const [tool] = await fromArazzo(arazzoWith([mixed]), { sources: { pets: generator } });

    expect(tool.annotations).toBeUndefined();
  });
});

describe('fromArazzo through the real generator on OpenAPI 3.2 operations', () => {
  const safeAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const catalogDoc = (): any => ({
    openapi: '3.2.0',
    info: { title: 'Catalog', version: '1.0.0' },
    servers: [{ url: 'https://catalog.example.com' }],
    paths: {
      '/search': {
        query: {
          operationId: 'searchItems',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { term: { type: 'string' } }, required: ['term'] },
              },
            },
          },
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
                },
              },
            },
          },
        },
      },
      '/items/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        additionalOperations: {
          LINK: {
            operationId: 'linkItem',
            parameters: [{ name: 'Link', in: 'header', required: true, schema: { type: 'string' } }],
            responses: { '204': { description: 'Linked' } },
          },
        },
      },
      // a tilde in the path is `~0` in a JSON Pointer
      '/a~b': {
        additionalOperations: { PURGE: { operationId: 'purgeCache', responses: { '204': { description: 'Purged' } } } },
      },
    },
  });
  const catalogGenerator = () => OpenAPIToolGenerator.fromJSON(catalogDoc());
  const catalogFlow = (...steps: any[]): any =>
    arazzoWith(
      [
        simpleWorkflow({
          inputs: undefined,
          outputs: undefined,
          steps: steps.map((step, index) => ({ stepId: `s${index}`, ...step })),
        }),
      ],
      { sourceDescriptions: [{ name: 'catalog', url: 'https://x/catalog.json' }] },
    );
  const pointer = (rest: string) => `{$sourceDescriptions.catalog.url}#/paths/${rest}`;
  const stepsOf = (tool: { metadata: { workflow?: { steps: unknown[] } } }) =>
    tool.metadata.workflow!.steps as OperationStepIR[];
  const expectEmbeddedOperation = async (step: OperationStepIR, path: string, method: string): Promise<void> => {
    const direct = await (await catalogGenerator()).generateTool(path, method);
    expect(step.operation.inputSchema).toEqual(direct.inputSchema);
    expect(step.operation.outputSchema).toEqual(direct.outputSchema);
    expect(step.operation.mapper).toEqual(direct.mapper);
    expect(step.operation.servers).toEqual(direct.metadata.servers);
  };

  it('resolves a step naming a query operation by operationId', async () => {
    const [tool] = await fromArazzo(catalogFlow({ operationId: 'searchItems' }), {
      sources: { catalog: await catalogGenerator() },
    });
    const [step] = stepsOf(tool);

    expect(step).toMatchObject({ kind: 'operation', source: 'catalog', path: '/search', method: 'query', operationId: 'searchItems' });
    // the request body of a query operation reaches the embedded operation
    expect(step.operation.inputSchema.properties).toEqual({ term: { type: 'string', 'x-parameter-location': 'body' } });
    expect(step.operation.inputSchema.required).toEqual(['term']);
    expect(step.operation.mapper).toEqual([
      { inputKey: 'term', type: 'body', key: 'term', required: true, serialization: { contentType: 'application/json' } },
    ]);
    expect(step.operation.outputSchema).toMatchObject({ type: 'array', 'x-status-code': 200 });
    await expectEmbeddedOperation(step, '/search', 'query');
  });

  it('resolves a step naming an additionalOperations entry by operationId', async () => {
    const [tool] = await fromArazzo(catalogFlow({ operationId: 'linkItem' }), {
      sources: { catalog: await catalogGenerator() },
    });
    const [step] = stepsOf(tool);

    // the method is the key as written in the document
    expect(step).toMatchObject({ kind: 'operation', source: 'catalog', path: '/items/{id}', method: 'LINK', operationId: 'linkItem' });
    expect(step.operation.mapper.map((entry) => [entry.inputKey, entry.type])).toEqual([
      ['id', 'path'],
      ['Link', 'header'],
    ]);
    expect(step.operation.outputSchema).toMatchObject({ type: 'null', 'x-status-code': 204 });
    await expectEmbeddedOperation(step, '/items/{id}', 'LINK');
  });

  it.each([
    ['an additionalOperations method as written', '~1items~1{id}/additionalOperations/LINK', '/items/{id}', 'LINK'],
    ['a path holding a tilde, written ~0', '~1a~0b/additionalOperations/PURGE', '/a~b', 'PURGE'],
    ['the query field', '~1search/query', '/search', 'query'],
    ['the query field in upper case', '~1search/QUERY', '/search', 'query'],
  ])('resolves an operationPath naming %s', async (_label, rest, path, method) => {
    const [tool] = await fromArazzo(catalogFlow({ operationPath: pointer(rest) }), {
      sources: { catalog: await catalogGenerator() },
    });
    const [step] = stepsOf(tool);

    // the step records the method as the document spells it, and no operationId a pointer does not give
    expect(step).toMatchObject({ kind: 'operation', source: 'catalog', path, method });
    expect(step.operationId).toBeUndefined();
    await expectEmbeddedOperation(step, path, method);
  });

  it.each([
    ['LINK written in lower case', '~1items~1{id}/additionalOperations/link', 'link', '\\/items\\/\\{id\\}'],
    ['PURGE written in mixed case', '~1a~0b/additionalOperations/Purge', 'Purge', '\\/a~b'],
  ])('does not resolve an operationPath naming %s', async (_label, rest, method, path) => {
    // pointers and method filters are exact: `link` is not the `LINK` key
    await expectArazzoError(
      fromArazzo(catalogFlow({ operationPath: pointer(rest) }), { sources: { catalog: await catalogGenerator() } }),
      new RegExp(`Failed to resolve ${method} ${path} from source "catalog": Operation not found: ${method} ${path}`),
      '/workflows/0/steps/0',
    );
  });

  it('infers read-only for a workflow of query steps only', async () => {
    const [byId, byPointer, both] = await fromArazzo(
      arazzoWith(
        [
          simpleWorkflow({ workflowId: 'byId', inputs: undefined, outputs: undefined, steps: [{ stepId: 's', operationId: 'searchItems' }] }),
          simpleWorkflow({ workflowId: 'byPointer', inputs: undefined, outputs: undefined, steps: [{ stepId: 's', operationPath: pointer('~1search/query') }] }),
          simpleWorkflow({
            workflowId: 'both',
            inputs: undefined,
            outputs: undefined,
            steps: [
              { stepId: 'a', operationId: 'searchItems' },
              { stepId: 'b', operationPath: pointer('~1search/query') },
            ],
          }),
        ],
        { sourceDescriptions: [{ name: 'catalog', url: 'https://x/catalog.json' }] },
      ),
      { sources: { catalog: await catalogGenerator() } },
    );

    expect(byId.annotations).toEqual(safeAnnotations);
    expect(byPointer.annotations).toEqual(safeAnnotations);
    expect(both.annotations).toEqual(safeAnnotations);
  });

  it('does not infer read-only for a workflow containing an additionalOperations method', async () => {
    const [byId, byPointer, mixed] = await fromArazzo(
      arazzoWith(
        [
          simpleWorkflow({ workflowId: 'byId', inputs: undefined, outputs: undefined, steps: [{ stepId: 's', operationId: 'linkItem' }] }),
          simpleWorkflow({ workflowId: 'byPointer', inputs: undefined, outputs: undefined, steps: [{ stepId: 's', operationPath: pointer('~1items~1{id}/additionalOperations/LINK') }] }),
          simpleWorkflow({
            workflowId: 'mixed',
            inputs: undefined,
            outputs: undefined,
            steps: [
              { stepId: 'a', operationId: 'searchItems' },
              { stepId: 'b', operationId: 'linkItem' },
            ],
          }),
        ],
        { sourceDescriptions: [{ name: 'catalog', url: 'https://x/catalog.json' }] },
      ),
      { sources: { catalog: await catalogGenerator() } },
    );

    expect(byId.annotations).toBeUndefined();
    expect(byPointer.annotations).toBeUndefined();
    expect(mixed.annotations).toBeUndefined();
  });

  it('names the additional method as written when the document has no such operation', async () => {
    await expectArazzoError(
      fromArazzo(catalogFlow({ operationPath: pointer('~1items~1{id}/additionalOperations/PURGE') }), {
        sources: { catalog: await catalogGenerator() },
      }),
      /Failed to resolve PURGE \/items\/\{id\} from source "catalog": Operation not found: PURGE \/items\/\{id\}/,
      '/workflows/0/steps/0',
    );
  });
});

describe('fromArazzo operations follow the declared version', () => {
  const responses = { '200': { description: 'OK' } };
  const catalog = (openapi: unknown): any => ({
    ...(openapi === undefined ? {} : { openapi }),
    info: { title: 'Catalog', version: '1.0.0' },
    paths: {
      '/search': { get: { operationId: 'readSearch', responses }, query: { operationId: 'searchItems', responses } },
      '/items/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        additionalOperations: { LINK: { operationId: 'linkItem', responses } },
      },
    },
  });
  const generatorFor = (openapi: unknown) => OpenAPIToolGenerator.fromJSON(catalog(openapi), { validate: false });
  const flow = (step: any): any =>
    arazzoWith(
      [simpleWorkflow({ inputs: undefined, outputs: undefined, steps: [{ stepId: 's', ...step }] })],
      { sourceDescriptions: [{ name: 'catalog', url: 'https://x/catalog.json' }] },
    );
  const pointer = (rest: string) => `{$sourceDescriptions.catalog.url}#/paths/${rest}`;
  const run = async (openapi: unknown, step: any) =>
    fromArazzo(flow(step), { sources: { catalog: await generatorFor(openapi) } });

  it.each(['3.2.0', '3.2.1', '3.3.0'])('resolves query and additionalOperations in a document declaring %s', async (openapi) => {
    for (const [step, method] of [
      [{ operationId: 'searchItems' }, 'query'],
      [{ operationId: 'linkItem' }, 'LINK'],
      [{ operationPath: pointer('~1search/query') }, 'query'],
      [{ operationPath: pointer('~1items~1{id}/additionalOperations/LINK') }, 'LINK'],
    ] as const) {
      const [tool] = await run(openapi, step);

      expect((tool.metadata.workflow!.steps[0] as OperationStepIR).method).toBe(method);
    }
  });

  it.each(['3.0.0', '3.0.3', '3.1.0', '3.1.1'])(
    'finds neither a query nor an additionalOperations operationId in a document declaring %s',
    async (openapi) => {
      await expectArazzoError(run(openapi, { operationId: 'searchItems' }), /operationId "searchItems" not found/);
      await expectArazzoError(run(openapi, { operationId: 'linkItem' }), /operationId "linkItem" not found/);
      // the fixed methods of the same document are still found
      const [tool] = await run(openapi, { operationId: 'readSearch' });
      expect((tool.metadata.workflow!.steps[0] as OperationStepIR).method).toBe('get');
    },
  );

  it.each(['3.0.0', '3.1.0'])('does not resolve a query or additionalOperations operationPath in %s', async (openapi) => {
    await expectArazzoError(
      run(openapi, { operationPath: pointer('~1search/query') }),
      /Failed to resolve QUERY \/search from source "catalog": .*not found/i,
      '/workflows/0/steps/0',
    );
    await expectArazzoError(
      run(openapi, { operationPath: pointer('~1items~1{id}/additionalOperations/LINK') }),
      /Failed to resolve LINK \/items\/\{id\} from source "catalog": .*not found/i,
      '/workflows/0/steps/0',
    );
  });

  it.each([
    ['no version', undefined],
    ['a malformed version', 'banana'],
    ['a version that is not a string', 3.2],
  ])('reads only the eight historical methods when the document has %s', async (_label, openapi) => {
    await expectArazzoError(run(openapi, { operationId: 'searchItems' }), /operationId "searchItems" not found/);
    await expectArazzoError(run(openapi, { operationId: 'linkItem' }), /operationId "linkItem" not found/);
    const [tool] = await run(openapi, { operationId: 'readSearch' });
    expect((tool.metadata.workflow!.steps[0] as OperationStepIR).method).toBe('get');
  });
});

describe('fromArazzo workflow graph checks', () => {
  it('rejects unknown and cyclic dependsOn chains', async () => {
    const unknown = arazzoWith([simpleWorkflow({ dependsOn: ['ghost'], outputs: undefined })]);
    await expectArazzoError(fromArazzo(unknown, { sources: sources() }), /dependsOn unknown workflow/);

    const cyclic = arazzoWith([
      simpleWorkflow({ workflowId: 'a', dependsOn: ['b'], outputs: undefined }),
      simpleWorkflow({ workflowId: 'b', dependsOn: ['a'], outputs: undefined }),
    ]);
    await expectArazzoError(fromArazzo(cyclic, { sources: sources() }), /Cyclic dependsOn chain: (a -> b -> a|b -> a -> b)/);
  });

  it('rejects recursive workflow invocation and unknown nested targets', async () => {
    const selfCall = arazzoWith([
      simpleWorkflow({ workflowId: 'a', outputs: undefined, steps: [{ stepId: 's', workflowId: 'a' }] }),
    ]);
    await expectArazzoError(fromArazzo(selfCall, { sources: sources() }), /Cyclic workflow invocation: a -> a/);

    const unknownTarget = arazzoWith([
      simpleWorkflow({ workflowId: 'a', outputs: undefined, steps: [{ stepId: 's', workflowId: 'ghost' }] }),
    ]);
    // Unknown nested targets surface at the step level after graph construction
    await expectArazzoError(fromArazzo(unknownTarget, { sources: sources() }), /references unknown workflow "ghost"/);
  });

  it('accepts valid dependsOn chains', async () => {
    const chain = arazzoWith([
      simpleWorkflow({ workflowId: 'a', outputs: undefined }),
      simpleWorkflow({ workflowId: 'b', dependsOn: ['a'], outputs: undefined }),
    ]);
    const tools = await fromArazzo(chain, { sources: sources() });
    expect(tools[1].metadata.workflow!.dependsOn).toEqual(['a']);
  });
});

describe('fromArazzo request bodies', () => {
  it('captures payload expressions, replacements, and contentType', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [
          {
            stepId: 'create',
            operationId: 'createPet',
            requestBody: {
              contentType: 'application/json',
              payload: { name: '{$inputs.petId} the pet', 'meta/kind': '$inputs.petId', fixed: 1 },
              replacements: [
                { target: '/fixed', value: '$statusCode' },
                { target: '/name', value: 'literal' },
              ],
            },
          },
        ],
      }),
    ]);
    const [tool] = await fromArazzo(doc, { sources: sources() });
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step.requestBody?.contentType).toBe('application/json');
    expect(step.requestBody?.payload).toEqual({ name: '{$inputs.petId} the pet', 'meta/kind': '$inputs.petId', fixed: 1 });
    expect(step.requestBody?.payloadExpressions?.map((e) => e.pointer)).toEqual(['/name', '/meta~1kind']);
    expect(step.requestBody?.replacements).toEqual([
      { target: '/fixed', value: { kind: 'expression', expression: { type: 'statusCode', raw: '$statusCode', path: [] } } },
      { target: '/name', value: { kind: 'literal', value: 'literal' } },
    ]);
  });

  it('rejects malformed request bodies and replacements', async () => {
    const badBody = arazzoWith([
      simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: 'createPet', requestBody: 'x' }] }),
    ]);
    await expectArazzoError(fromArazzo(badBody, { sources: sources() }), /requestBody must be an object/);

    const badReplacements = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 's', operationId: 'createPet', requestBody: { payload: {}, replacements: 'x' } }],
      }),
    ]);
    await expectArazzoError(fromArazzo(badReplacements, { sources: sources() }), /replacements must be an array/);

    const badReplacement = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 's', operationId: 'createPet', requestBody: { payload: {}, replacements: [{ value: 1 }] } }],
      }),
    ]);
    await expectArazzoError(fromArazzo(badReplacement, { sources: sources() }), /Replacement requires a string "target"/);
  });
});

describe('fromArazzo output schema derivation', () => {
  const flowWith = (outputs: Record<string, string>, stepOutputs: Record<string, string> = { pet: '$response.body' }) =>
    arazzoWith([
      simpleWorkflow({
        steps: [
          {
            stepId: 'fetch',
            operationId: 'getPet',
            parameters: [{ name: 'petId', in: 'path', value: '$inputs.petId' }],
            outputs: stepOutputs,
          },
        ],
        outputs,
      }),
    ]);

  const outputProp = async (outputs: Record<string, string>, stepOutputs?: Record<string, string>) => {
    const [tool] = await fromArazzo(flowWith(outputs, stepOutputs), { sources: sources() });
    return (tool.outputSchema as any).properties;
  };

  it('derives scalar shapes for statusCode, url, method, and headers', async () => {
    const props = await outputProp({ code: '$statusCode', where: '$url', how: '$method' });
    expect(props.code.type).toBe('number');
    expect(props.where.type).toBe('string');
    expect(props.how.type).toBe('string');
  });

  it('chases step outputs into response body schemas with pointers', async () => {
    const props = await outputProp(
      { owner: '$steps.fetch.outputs.ownerEmail', photo: '$steps.fetch.outputs.firstPhoto' },
      { ownerEmail: '$response.body#/owner/email', firstPhoto: '$response.body#/photos/0/url' },
    );
    expect(props.owner.type).toBe('string');
    expect(props.photo.type).toBe('string');
  });

  it('degrades unresolvable outputs to unknown with the raw expression preserved', async () => {
    const props = await outputProp(
      {
        missing: '$steps.fetch.outputs.nope',
        badStep: '$steps.ghost.outputs.x',
        shallow: '$steps.fetch.foo',
        input: '$inputs.petId',
        inputMissing: '$inputs.ghost',
        wf: '$workflows.other.outputs.x',
        header: '$steps.fetch.outputs.hdr',
        deadEnd: '$steps.fetch.outputs.badPtr',
      },
      { hdr: '$response.header.X-Trace', badPtr: '$response.body#/owner/missing/deep' },
    );
    expect(props.missing).toEqual({ description: 'Arazzo output: $steps.fetch.outputs.nope' });
    expect(props.badStep.description).toContain('$steps.ghost');
    expect(props.shallow.type).toBeUndefined();
    expect(props.input.type).toBe('string');
    expect(props.inputMissing.type).toBeUndefined();
    expect(props.wf.type).toBeUndefined();
    expect(props.header.type).toBe('string');
    expect(props.deadEnd.type).toBeUndefined();
  });

  it('caps self-referential step output chases', async () => {
    const props = await outputProp({ loop: '$steps.fetch.outputs.self' }, { self: '$steps.fetch.outputs.self' });
    expect(props.loop).toEqual({ description: 'Arazzo output: $steps.fetch.outputs.self' });
  });

  it('uses the first status variant for multi-response operations', async () => {
    const multi = petstoreDoc();
    multi.paths['/pets/{petId}'].get.responses['404'] = {
      description: 'Not found',
      content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' } } } } },
    };
    const [tool] = await fromArazzo(flowWith({ pet: '$steps.fetch.outputs.pet' }), {
      sources: { pets: multi, orders: ordersDoc() },
    });
    const props = (tool.outputSchema as any).properties;
    expect(props.pet.properties.id).toEqual({ type: 'string' });
  });

  // the 404's schema used to be the type of the output
  it('leaves an output open when the success response of its step has no schema', async () => {
    const open = petstoreDoc();
    open.paths['/pets/{petId}'].get.responses = {
      '200': { description: 'Any JSON', content: { 'application/json': {} } },
      '404': { description: 'Not found', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } },
    };
    const [tool] = await fromArazzo(flowWith({ id: '$steps.fetch.outputs.id' }, { id: '$response.body#/id' }), {
      sources: { pets: open, orders: ordersDoc() },
    });
    expect((tool.outputSchema as any).properties.id).toEqual({ description: 'Arazzo output: $steps.fetch.outputs.id' });
  });

  it('ignores outputs referencing nested workflow steps', async () => {
    const doc = arazzoWith([
      simpleWorkflow({ workflowId: 'inner', outputs: undefined }),
      simpleWorkflow({
        workflowId: 'outer',
        steps: [{ stepId: 'call', workflowId: 'inner' }],
        outputs: { x: '$steps.call.outputs.pet' },
      }),
    ]);
    const tools = await fromArazzo(doc, { sources: sources() });
    const props = (tools[1].outputSchema as any).properties;
    expect(props.x).toEqual({ description: 'Arazzo output: $steps.call.outputs.pet' });
  });
});

describe('fromArazzo remaining coverage', () => {
  it('rejects bare dotted roots like $inputs', () => {
    expect(() => parseRuntimeExpression('$inputs')).toThrow(/missing a name/);
  });

  it('captures workflow-level parameters, success actions, and typed criteria', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        parameters: [{ name: 'tenant', in: 'header', value: '$inputs.petId' }],
        successActions: [{ name: 'done', type: 'end' }],
        steps: [
          {
            stepId: 'fetch',
            operationId: 'getPet',
            parameters: [{ name: 'petId', in: 'path', value: 'x' }],
            successCriteria: [
              { context: '$response.body', condition: '$[0].id', type: { type: 'jsonpath', version: 'draft-goessner-dispatch-jsonpath-00' } },
            ],
          },
        ],
      }),
    ]);
    const [tool] = await fromArazzo(doc, { sources: sources() });
    const ir = tool.metadata.workflow!;
    expect(ir.parameters).toEqual([
      { name: 'tenant', in: 'header', value: { kind: 'expression', expression: { type: 'inputs', raw: '$inputs.petId', path: ['petId'] } } },
    ]);
    expect(ir.successActions).toEqual([{ name: 'done', kind: 'success', type: 'end' }]);
    const step = ir.steps[0] as OperationStepIR;
    expect(step.successCriteria).toEqual([
      {
        context: { type: 'response', raw: '$response.body', path: [], source: 'body' },
        condition: '$[0].id',
        type: 'jsonpath',
        version: 'draft-goessner-dispatch-jsonpath-00',
      },
    ]);
  });

  it('rejects malformed reusable parameter components', async () => {
    const doc = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [{ stepId: 'f', operationId: 'getPet', parameters: [{ reference: '$components.parameters.broken' }] }],
        }),
      ],
      { components: { parameters: { broken: { in: 'query', value: 1 } as any } } },
    );
    await expectArazzoError(fromArazzo(doc, { sources: sources() }), /Parameter requires a non-empty string "name"/);
  });

  it('degrades direct workflow-level $response.body outputs to unknown', async () => {
    const doc = arazzoWith([simpleWorkflow({ outputs: { direct: '$response.body' } })]);
    const [tool] = await fromArazzo(doc, { sources: sources() });
    expect((tool.outputSchema as any).properties.direct).toEqual({ description: 'Arazzo output: $response.body' });
  });

  it('applies description and property trims to consolidated schemas', async () => {
    const workflow = simpleWorkflow({
      inputs: {
        type: 'object',
        properties: {
          petId: {
            type: 'object',
            description: 'A very long description that should be truncated at some point for budget reasons',
            properties: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' } },
          },
        },
      },
    });
    const [tool] = await fromArazzo(arazzoWith([workflow]), {
      sources: sources(),
      generateOptions: { maxDescriptionLength: 20, maxProperties: 2 },
    });
    const petId = (tool.inputSchema as any).properties.petId;
    // description capped first, then the property-omission note appends
    expect(petId.description).toMatch(/^A very long descrip… \[1 additional property omitted/);
    expect(Object.keys(petId.properties)).toHaveLength(2);
    const out = (tool.outputSchema as any).properties.pet;
    expect(Object.keys(out.properties).length).toBeLessThanOrEqual(2);
  });
});

describe('fromArazzo branch completeness', () => {
  it('rejects wrong criterion-object types and non-numeric retryLimit', async () => {
    const bad1 = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 's', operationId: 'getPet', parameters: [{ name: 'petId', in: 'path', value: 'x' }], successCriteria: [{ condition: 'x', context: '$statusCode', type: { type: 'simple', version: 'v' } }] }],
      }),
    ]);
    await expectArazzoError(fromArazzo(bad1, { sources: sources() }), /requires "type" \(jsonpath\|xpath\)/);

    const bad2 = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 's', operationId: 'getPet', parameters: [{ name: 'petId', in: 'path', value: 'x' }], onFailure: [{ name: 'r', type: 'retry', retryLimit: 'lots' }] }],
      }),
    ]);
    await expectArazzoError(fromArazzo(bad2, { sources: sources() }), /non-negative integer/);

    const bad3 = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [{ stepId: 's', operationId: 'getPet', parameters: [{ name: 'petId', in: 'path', value: 'x' }], onFailure: [{ name: 'r', type: 'retry', retryLimit: -2 }] }],
      }),
    ]);
    await expectArazzoError(fromArazzo(bad3, { sources: sources() }), /non-negative integer/);
  });

  it('rejects duplicate location-less workflow-level parameters', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        parameters: [{ name: 'a', value: 1 }, { name: 'a', value: 2 }],
      }),
    ]);
    await expectArazzoError(fromArazzo(doc, { sources: sources() }), /Duplicate parameter "a"/);
  });

  it('tolerates missing options.sources and skips pathless or malformed source paths', async () => {
    const noSources = arazzoWith([simpleWorkflow({ outputs: undefined })]);
    await expectArazzoError(fromArazzo(noSources, { } as any), /not found in any supplied source/);

    const oddDoc: any = {
      openapi: '3.0.0',
      info: { title: 'Odd', version: '1.0.0' },
      paths: { '/null': null, '/noid': { get: { responses: { '200': { description: 'OK' } } } } },
    };
    const doc = arazzoWith([simpleWorkflow({ outputs: undefined })]);
    await expectArazzoError(
      fromArazzo(doc, { sources: { pets: oddDoc, orders: ordersDoc() } }),
      /not found in any supplied source/,
    );

    const pathless: any = { openapi: '3.0.0', info: { title: 'Empty', version: '1.0.0' } };
    await expectArazzoError(
      fromArazzo(doc, { sources: { pets: pathless } }),
      /not found in any supplied source/,
    );
  });

  it('marks later workflows done before revisiting them in the cycle check', async () => {
    const doc = arazzoWith([
      simpleWorkflow({ workflowId: 'first', dependsOn: ['second'], outputs: undefined }),
      simpleWorkflow({ workflowId: 'second', outputs: undefined }),
    ]);
    const tools = await fromArazzo(doc, { sources: sources() });
    expect(tools).toHaveLength(2);
  });

  it('carries goto targets, step descriptions, and criteria-less actions into the IR', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [
          {
            stepId: 'fetch',
            description: 'First step',
            operationId: 'getPet',
            parameters: [{ name: 'petId', in: 'path', value: 'x' }],
            onSuccess: [{ name: 'jump', type: 'goto', stepId: 'fetch' }],
            onFailure: [{ name: 'redo', type: 'goto', workflowId: 'getPetFlow' }],
          },
        ],
      }),
    ]);
    const [tool] = await fromArazzo(doc, { sources: sources() });
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step.description).toBe('First step');
    expect(step.onSuccess).toEqual([{ name: 'jump', kind: 'success', type: 'goto', stepId: 'fetch' }]);
    expect(step.onFailure).toEqual([{ name: 'redo', kind: 'failure', type: 'goto', workflowId: 'getPetFlow' }]);
  });

  it('walks pointers through boolean sub-schemas without crashing', async () => {
    const boolDoc = petstoreDoc();
    boolDoc.paths['/pets/{petId}'].get.responses['200'].content['application/json'].schema = {
      type: 'object',
      properties: { anything: true },
    };
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: { deep: '$steps.fetch.outputs.deep' },
        steps: [
          {
            stepId: 'fetch',
            operationId: 'getPet',
            parameters: [{ name: 'petId', in: 'path', value: 'x' }],
            outputs: { deep: '$response.body#/anything/nested' },
          },
        ],
      }),
    ]);
    const [tool] = await fromArazzo(doc, { sources: { pets: boolDoc, orders: ordersDoc() } });
    expect((tool.outputSchema as any).properties.deep).toEqual({ description: 'Arazzo output: $steps.fetch.outputs.deep' });
  });

  it('handles $inputs outputs when the workflow has no or shapeless inputs', async () => {
    const noInputs = arazzoWith([
      simpleWorkflow({ inputs: undefined, outputs: { echo: '$inputs.petId' }, steps: [{ stepId: 's', operationId: 'listPets' }] }),
    ]);
    const [t1] = await fromArazzo(noInputs, { sources: sources() });
    expect((t1.outputSchema as any).properties.echo.type).toBeUndefined();

    const shapeless = arazzoWith([
      simpleWorkflow({ inputs: { type: 'object' }, outputs: { echo: '$inputs.petId' }, steps: [{ stepId: 's', operationId: 'listPets' }] }),
    ]);
    const [t2] = await fromArazzo(shapeless, { sources: sources() });
    expect((t2.outputSchema as any).properties.echo.type).toBeUndefined();
  });

  it('resolves formats and defaults the printer depth for type signatures', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        inputs: { type: 'object', properties: { petId: { type: 'string', format: 'uuid' } } },
        outputs: undefined,
      }),
    ]);
    const [tool] = await fromArazzo(doc, { sources: sources(), generateOptions: { resolveFormats: true, emitTypeSignatures: true } });
    expect((tool.inputSchema as any).properties.petId.pattern).toBeDefined();
    expect(tool.metadata.typescript?.signature).toContain('petId');
  });

  it('falls back through the description forms', async () => {
    const doc = arazzoWith([
      simpleWorkflow({ workflowId: 'bare', summary: undefined, description: undefined, outputs: undefined }),
      simpleWorkflow({ workflowId: 'descOnly', summary: undefined, description: 'Only description.', outputs: undefined }),
    ]);
    const tools = await fromArazzo(doc, { sources: sources() });
    expect(tools[0].description).toBe('Arazzo workflow: bare');
    expect(tools[0].title).toBeUndefined();
    expect(tools[1].description).toBe('Only description.');
  });
});

describe('fromArazzo review-fix regressions', () => {
  it('expands YAML anchors so payload expressions cover every occurrence', async () => {
    const yamlDoc = [
      'arazzo: 1.0.0',
      'info: { title: F, version: "1" }',
      'sourceDescriptions: [{ name: pets, url: "https://x" }]',
      'workflows:',
      '  - workflowId: w',
      '    steps:',
      '      - stepId: s',
      '        operationId: createPet',
      '        requestBody:',
      '          payload:',
      '            a: &shared { v: $inputs.foo }',
      '            b: *shared',
    ].join('\n');
    const [tool] = await fromArazzo(yamlDoc, { sources: { pets: petstoreDoc() } });
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step.requestBody?.payloadExpressions?.map((e) => e.pointer).sort()).toEqual(['/a/v', '/b/v']);
    expect(JSON.stringify(tool)).toBeDefined();
  });

  it('rejects cyclic YAML documents with an ArazzoError', async () => {
    const cyclic = ['arazzo: 1.0.0', 'x: &c', '  self: *c'].join('\n');
    await expectArazzoError(fromArazzo(cyclic, { sources: {} }), /JSON-serializable/);
    const loop: any = { arazzo: '1.0.0' };
    loop.self = loop;
    await expectArazzoError(fromArazzo(loop, { sources: {} }), /JSON-serializable/);
  });

  it('supports the $message expression root', async () => {
    expect(parseRuntimeExpression('$message.body#/x')).toEqual({
      type: 'message',
      raw: '$message.body#/x',
      path: [],
      source: 'body',
      pointer: '/x',
    });
    expect(parseRuntimeExpression('$message.header.X-Id').name).toBe('X-Id');
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [
          {
            stepId: 's',
            operationId: 'getPet',
            parameters: [{ name: 'petId', in: 'path', value: 'x' }],
            successCriteria: [{ condition: 'ok', context: '$message.body', type: 'regex' }],
          },
        ],
      }),
    ]);
    const [tool] = await fromArazzo(doc, { sources: sources() });
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step.successCriteria![0].context?.type).toBe('message');
  });

  it('keeps unknown-root dollar strings literal at exact boundaries', () => {
    expect(parseExpressionValue('$request-id')).toEqual({ kind: 'literal', value: '$request-id' });
    expect(parseExpressionValue('$urlx')).toEqual({ kind: 'literal', value: '$urlx' });
    expect(parseExpressionValue('$inputsfoo')).toEqual({ kind: 'literal', value: '$inputsfoo' });
  });

  it('resolves dotted component names', async () => {
    const doc = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [
            { stepId: 's', operationId: 'getPet', parameters: [{ reference: '$components.parameters.my.org.petId' }] },
          ],
        }),
      ],
      { components: { parameters: { 'my.org.petId': { name: 'petId', in: 'path', value: 'x' } } } },
    );
    const [tool] = await fromArazzo(doc, { sources: sources() });
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    expect(step.parameters![0].name).toBe('petId');
  });

  it('accepts cross-document dependsOn expressions and rejects malformed ones', async () => {
    const doc = arazzoWith([
      simpleWorkflow({ dependsOn: ['$sourceDescriptions.flows.otherWf'], outputs: undefined }),
    ]);
    doc.sourceDescriptions.push({ name: 'flows', url: 'https://x/flows.yaml', type: 'arazzo' });
    const [tool] = await fromArazzo(doc, { sources: sources() });
    expect(tool.metadata.workflow!.dependsOn).toEqual(['$sourceDescriptions.flows.otherWf']);

    const badSource = arazzoWith([
      simpleWorkflow({ dependsOn: ['$sourceDescriptions.ghost.wf'], outputs: undefined }),
    ]);
    await expectArazzoError(fromArazzo(badSource, { sources: sources() }), /must reference a declared source/);

    const notArray = arazzoWith([simpleWorkflow({ dependsOn: 'other', outputs: undefined })]);
    await expectArazzoError(fromArazzo(notArray, { sources: sources() }), /must be an array/);

    const badEntry = arazzoWith([simpleWorkflow({ dependsOn: [42], outputs: undefined })]);
    await expectArazzoError(fromArazzo(badEntry, { sources: sources() }), /entries must be strings/);
  });

  it('rejects non-string criterion contexts as ArazzoError, not a crash', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [
          {
            stepId: 's',
            operationId: 'getPet',
            parameters: [{ name: 'petId', in: 'path', value: 'x' }],
            successCriteria: [{ condition: 'x', context: 123, type: 'regex' }],
          },
        ],
      }),
    ]);
    await expectArazzoError(fromArazzo(doc, { sources: sources() }), /"context" must be a runtime expression string/);
  });

  it('gives cross-document workflow steps the nested-unsupported error and rejects their request bodies', async () => {
    const crossDoc = arazzoWith([
      simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', workflowId: '$sourceDescriptions.flows.wf' }] }),
    ]);
    crossDoc.sourceDescriptions.push({ name: 'flows', url: 'https://x/f.yaml', type: 'arazzo' });
    await expectArazzoError(fromArazzo(crossDoc, { sources: sources() }), /nested Arazzo sources are not supported/);

    const bodyOnWorkflow = arazzoWith([
      simpleWorkflow({ workflowId: 'a', outputs: undefined }),
      simpleWorkflow({
        workflowId: 'b',
        outputs: undefined,
        steps: [{ stepId: 's', workflowId: 'a', requestBody: { payload: {} } }],
      }),
    ]);
    await expectArazzoError(fromArazzo(bodyOnWorkflow, { sources: sources() }), /must not declare a requestBody/);
  });

  it('re-validates reusable-sourced actions and parameters fully', async () => {
    const smuggledGoto = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [{ stepId: 's', operationId: 'getPet', parameters: [{ name: 'petId', in: 'path', value: 'x' }], onSuccess: [{ reference: '$components.successActions.bad' }] }],
        }),
      ],
      { components: { successActions: { bad: { name: 'g', type: 'goto' } } } },
    );
    await expectArazzoError(fromArazzo(smuggledGoto, { sources: sources() }), /exactly one of "workflowId" or "stepId"/);

    const dupViaRefs = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [
            {
              stepId: 's',
              operationId: 'getPet',
              parameters: [
                { reference: '$components.parameters.petParam' },
                { reference: '$components.parameters.petParam' },
              ],
            },
          ],
        }),
      ],
      { components: { parameters: { petParam: { name: 'petId', in: 'path', value: 'x' } } } },
    );
    await expectArazzoError(fromArazzo(dupViaRefs, { sources: sources() }), /Duplicate parameter "petId"/);

    const noIn = arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [{ stepId: 's', operationId: 'getPet', parameters: [{ reference: '$components.parameters.inless' }] }],
        }),
      ],
      { components: { parameters: { inless: { name: 'petId', value: 'x' } as any } } },
    );
    await expectArazzoError(fromArazzo(noIn, { sources: sources() }), /requires "in"/);
  });

  it('never aliases the tool output schema with the embedded step schemas', async () => {
    const [tool] = await fromArazzo(arazzoWith([simpleWorkflow()]), { sources: sources() });
    const outputPet = (tool.outputSchema as any).properties.pet;
    const step = tool.metadata.workflow!.steps[0] as OperationStepIR;
    const embedded: any = step.operation.outputSchema;
    expect(outputPet.properties).not.toBe(embedded.properties);
    outputPet.properties.id.type = 'MUTATED';
    expect(embedded.properties.id.type).toBe('string');
  });

  it('reports per-index paths for action criteria failures', async () => {
    const doc = arazzoWith([
      simpleWorkflow({
        outputs: undefined,
        steps: [
          {
            stepId: 's',
            operationId: 'getPet',
            parameters: [{ name: 'petId', in: 'path', value: 'x' }],
            onFailure: [{ name: 'r', type: 'end', criteria: [{ condition: 'ok' }, { condition: '' }] }],
          },
        ],
      }),
    ]);
    await expectArazzoError(
      fromArazzo(doc, { sources: sources() }),
      /non-empty string "condition"/,
      '/workflows/0/steps/0/onFailure/0/criteria/1',
    );
  });
});

describe('fromArazzo location-less parameters through resolution', () => {
  it('resolves in-less workflow and nested-step parameters and dedupes them', async () => {
    const doc = arazzoWith(
      [
        simpleWorkflow({ workflowId: 'inner', outputs: undefined }),
        simpleWorkflow({
          workflowId: 'outer',
          outputs: undefined,
          parameters: [{ name: 'shared', value: 1 }],
          steps: [{ stepId: 'call', workflowId: 'inner', parameters: [{ name: 'input', value: '$inputs.petId' }] }],
        }),
      ],
    );
    const tools = await fromArazzo(doc, { sources: sources() });
    expect(tools[1].metadata.workflow!.parameters).toEqual([{ name: 'shared', value: { kind: 'literal', value: 1 } }]);
    const step = tools[1].metadata.workflow!.steps[0] as NestedWorkflowStepIR;
    expect(step.parameters![0].in).toBeUndefined();

    const dupInless = arazzoWith(
      [
        simpleWorkflow({ workflowId: 'inner', outputs: undefined }),
        simpleWorkflow({
          workflowId: 'outer',
          outputs: undefined,
          steps: [
            {
              stepId: 'call',
              workflowId: 'inner',
              parameters: [{ reference: '$components.parameters.p' }, { reference: '$components.parameters.p' }],
            },
          ],
        }),
      ],
      { components: { parameters: { p: { name: 'dup', value: 1 } as any } } },
    );
    await expectArazzoError(fromArazzo(dupInless, { sources: sources() }), /Duplicate parameter "dup"/);
  });
});

describe('fromArazzo over a source that references other documents', () => {
  const ok = { '200': { description: 'OK' } };
  const allowFile = { refResolution: { allowedProtocols: ['file'] } };

  /** A description in several files: a path item and an operation that are each a `$ref` to a sibling file. */
  const files = (): Record<string, unknown> => ({
    'openapi.json': {
      openapi: '3.0.0',
      info: { title: 'Pets', version: '1.0.0' },
      servers: [{ url: 'https://pets.example.com' }],
      paths: {
        '/pets': { $ref: 'paths/pets.json' },
        '/pets/{petId}': { get: { $ref: 'operations/get-pet.json' } },
      },
    },
    'paths/pets.json': { get: { operationId: 'listPets', responses: ok } },
    'operations/get-pet.json': {
      operationId: 'getPet',
      parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
      responses: ok,
    },
  });

  /** Runs `run` with `tree` written under a fresh temp directory, removed afterwards (that directory only). */
  const withFiles = async (tree: Record<string, unknown>, run: (dir: string) => Promise<void>): Promise<void> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-from-openapi-arazzo-'));
    try {
      for (const [name, content] of Object.entries(tree)) {
        const file = path.join(dir, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(content));
      }
      await run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const workflowOf = (...steps: any[]): any => arazzoWith([simpleWorkflow({ outputs: undefined, steps })]);
  const rejection = async (promise: Promise<unknown>): Promise<ArazzoError> => {
    try {
      await promise;
    } catch (error) {
      return error as ArazzoError;
    }
    throw new Error('expected a rejection');
  };

  it('resolves operationIds of a multi-file generator without generating tools first', async () => {
    await withFiles(files(), async (dir) => {
      const generator = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
      // Not dereferenced yet: the path item and the operation are still the references that name their files
      expect(generator.getDocument().paths['/pets']).toEqual({ $ref: 'paths/pets.json' });

      const doc = workflowOf(
        { stepId: 'list', operationId: 'listPets' },
        { stepId: 'read', operationId: '$sourceDescriptions.pets.getPet', parameters: [{ name: 'petId', in: 'path', value: 'x' }] },
      );
      const [tool] = await fromArazzo(doc, { sources: { pets: generator } });

      const [list, read] = tool.metadata.workflow!.steps as OperationStepIR[];
      expect([list.source, list.path, list.method, list.operationId]).toEqual(['pets', '/pets', 'get', 'listPets']);
      expect([read.source, read.path, read.method, read.operationId]).toEqual(['pets', '/pets/{petId}', 'get', 'getPet']);
      // The operations as the referenced files describe them
      expect(list.operation.mapper).toEqual([]);
      expect(read.operation.mapper).toEqual([expect.objectContaining({ inputKey: 'petId', type: 'path' })]);
      // The generator is left dereferenced, the state generation reuses
      expect(generator.getDocument().paths['/pets']).toEqual({ get: expect.objectContaining({ operationId: 'listPets' }) });
    });
  });

  it('resolves operationPaths of a multi-file generator without generating tools first', async () => {
    await withFiles(files(), async (dir) => {
      const generator = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
      const doc = workflowOf(
        { stepId: 'list', operationPath: '{$sourceDescriptions.pets.url}#/paths/~1pets/get' },
        {
          stepId: 'read',
          operationPath: '{$sourceDescriptions.pets.url}#/paths/~1pets~1{petId}/get',
          parameters: [{ name: 'petId', in: 'path', value: 'x' }],
        },
      );
      const [tool] = await fromArazzo(doc, { sources: { pets: generator } });

      const [list, read] = tool.metadata.workflow!.steps as OperationStepIR[];
      expect([list.path, list.method, list.operation.mapper]).toEqual(['/pets', 'get', []]);
      expect([read.path, read.method, read.operation.mapper.map((entry) => entry.inputKey)]).toEqual([
        '/pets/{petId}',
        'get',
        ['petId'],
      ]);
    });
  });

  describe('and whose operations share too much', () => {
    const responses = { ...ok, ...Object.fromEntries(Array.from({ length: 600 }, (_, index) => ['x-' + index, {}])) };
    const paths = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => ['/p' + index, { $ref: 'paths/shared.json' }]));
    const tooMuch = () => ({
      'openapi.json': { openapi: '3.1.0', info: { title: 'Pets', version: '1.0.0' }, paths },
      'paths/shared.json': { get: { responses } },
    });
    const doc = workflowOf({ stepId: 'read', operationPath: '{$sourceDescriptions.pets.url}#/paths/~1p7/get' });

    it('names the source and the step whose tool is refused, on every call', async () => {
      await withFiles(tooMuch(), async (dir) => {
        const generator = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
        for (let call = 0; call < 2; call++) {
          const error = await rejection(fromArazzo(doc, { sources: { pets: generator } }));
          expect(error).toBeInstanceOf(ArazzoError);
          expect(error.message).toMatch(/^Failed to resolve GET \/p7 from source "pets": The operations of the document share/);
          expect(error.context).toMatchObject({ path: '/workflows/0/steps/0', source: 'pets' });
        }
      });
    });

    it('makes the tool without validation, on every call: a single one reads what it needs', async () => {
      await withFiles(tooMuch(), async (dir) => {
        const file = path.join(dir, 'openapi.json');
        const generator = await OpenAPIToolGenerator.fromFile(file, { ...allowFile, validate: false });
        for (let call = 0; call < 2; call++) {
          const [tool] = await fromArazzo(doc, { sources: { pets: generator } });
          expect((tool.metadata.workflow!.steps[0] as OperationStepIR).path).toBe('/p7');
        }
      });
    });
  });

  it('passes on what else keeps a source from being read: a document that contains itself', async () => {
    const generator = await OpenAPIToolGenerator.fromYAML(
      [
        'openapi: 3.0.0',
        'info: { title: Pets, version: 1.0.0 }',
        'x-loop: &loop { self: *loop }',
        'paths: { /pets: { $ref: paths/pets.json } }',
      ].join('\n'),
      allowFile,
    );
    const error = await rejection(fromArazzo(workflowOf({ stepId: 'list', operationId: 'listPets' }), { sources: { pets: generator } }));
    expect(error.name).toBe('ParseError');
  });

  it('builds the same workflow as when the generator generated its tools first', async () => {
    await withFiles(files(), async (dir) => {
      const doc = workflowOf({ stepId: 'list', operationId: 'listPets' });
      const fresh = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
      const generated = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
      await generated.generateTools();

      expect(await fromArazzo(doc, { sources: { pets: fresh } })).toEqual(
        await fromArazzo(doc, { sources: { pets: generated } }),
      );
    });
  });

  it('reads each file once, however the source is used afterwards', async () => {
    await withFiles(files(), async (dir) => {
      const generator = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
      const validate = jest.spyOn(generator, 'validate');
      await fromArazzo(workflowOf({ stepId: 'list', operationId: 'listPets' }), { sources: { pets: generator } });
      expect(validate).toHaveBeenCalledTimes(1);

      // Dereferenced now: indexing it again needs nothing
      await fromArazzo(workflowOf({ stepId: 'list', operationId: 'listPets' }), { sources: { pets: generator } });
      expect(validate).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves a source without a path item or operation reference as it is, without validating it', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(petstoreDoc());
    const validate = jest.spyOn(generator, 'validate');

    await fromArazzo(arazzoWith([simpleWorkflow()]), { sources: { pets: generator, orders: ordersDoc() } });

    expect(validate).not.toHaveBeenCalled();
  });

  it('does not read what a generator that does not dereference holds, and finds none of its operations', async () => {
    await withFiles(files(), async (dir) => {
      const generator = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), {
        ...allowFile,
        dereference: false,
      });
      await expectArazzoError(
        fromArazzo(workflowOf({ stepId: 'list', operationId: 'listPets' }), { sources: { pets: generator } }),
        /operationId "listPets" not found in any supplied source \(pets\)/,
      );
    });
  });

  it('names the reference that cannot be read, not a missing operation', async () => {
    const tree = files();
    delete tree['paths/pets.json'];
    await withFiles(tree, async (dir) => {
      const generator = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
      const error = await rejection(
        fromArazzo(workflowOf({ stepId: 'list', operationId: 'listPets' }), { sources: { pets: generator } }),
      );

      expect(error).toBeInstanceOf(ArazzoError);
      expect(error.message).toMatch(/^Failed to dereference source "pets": /);
      expect(error.message).toContain('paths/pets.json');
      expect(error.message).not.toMatch(/not found in any supplied source/);
      expect(error.path).toBe('/sourceDescriptions/0');
      expect(error.context).toMatchObject({ source: 'pets', sourcePath: '/paths/~1pets' });
      // The generator reports the same reference when it generates
      await expect(generator.generateTools()).rejects.toThrow(error.message.replace(/^Failed to dereference source "pets": /, ''));
    });
  });

  it('names a reference that cannot be read in a file the source references', async () => {
    const tree = files();
    tree['paths/pets.json'] = { get: { operationId: 'listPets', responses: { '200': { $ref: '../responses/missing.json' } } } };
    await withFiles(tree, async (dir) => {
      const generator = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
      const error = await rejection(
        fromArazzo(workflowOf({ stepId: 'list', operationId: 'listPets' }), { sources: { pets: generator } }),
      );

      expect(error).toBeInstanceOf(ArazzoError);
      expect(error.message).toMatch(/^Failed to dereference source "pets": /);
      expect(error.message).toContain('responses/missing.json');
      // Not in the source's own document: no JSON Pointer into it
      expect(error.context).toEqual({ path: '/sourceDescriptions/0', source: 'pets' });
    });
  });

  it('names the rule that refuses a reference of a raw source, at the source that holds it', async () => {
    const raw = { ...ordersDoc(), paths: { '/orders': { $ref: './orders/paths.json' } } };
    const doc = arazzoWith([simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: 'getOrder' }] })]);
    const error = await rejection(fromArazzo(doc, { sources: { pets: petstoreDoc(), orders: raw } }));

    expect(error).toBeInstanceOf(ArazzoError);
    expect(error.message).toMatch(/^Failed to dereference source "orders": Cannot read \$ref "\.\/orders\/paths\.json"/);
    expect(error.path).toBe('/sourceDescriptions/1');
    expect(error.context).toMatchObject({ source: 'orders', sourcePath: '/paths/~1orders' });
  });

  it('cuts a long source name in that message', async () => {
    const name = `orders${'x'.repeat(200)}`;
    const raw = { ...ordersDoc(), paths: { '/orders': { $ref: './orders/paths.json' } } };
    const doc = arazzoWith([simpleWorkflow({ outputs: undefined, steps: [{ stepId: 's', operationId: 'getOrder' }] })], {
      sourceDescriptions: [
        { name: 'pets', url: 'https://x/pets.json' },
        { name, url: 'https://x/orders.json' },
      ],
    });
    const error = await rejection(fromArazzo(doc, { sources: { pets: petstoreDoc(), [name]: raw } }));

    expect(error.message).toMatch(new RegExp(`^Failed to dereference source "${name.slice(0, 64)}\\.\\.\\.": Cannot read`));
    expect(error.context).toMatchObject({ source: name });
  });

  it('indexes a document that dereferences but that validation would reject, leaving the rejection to generation', async () => {
    const tree = files();
    (tree['openapi.json'] as any).info = undefined;
    await withFiles(tree, async (dir) => {
      const generator = await OpenAPIToolGenerator.fromFile(path.join(dir, 'openapi.json'), allowFile);
      await expectArazzoError(
        fromArazzo(workflowOf({ stepId: 'list', operationId: 'listPets' }), { sources: { pets: generator } }),
        /Failed to resolve GET \/pets from source "pets": Invalid OpenAPI document/,
      );
    });
  });
});

describe('fromArazzo over a source whose path items are references within it', () => {
  const ORDER = '/orders/{orderId}';
  const CART = '/carts/{orderId}';
  const POINTER = '#/paths/~1orders~1{orderId}';
  const operation = (operationId: string): any => ({
    operationId,
    parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
    responses: { '200': { description: 'OK' } },
  });
  const item = { get: operation('readOrder') };
  const component = (name: string) => ({ $ref: `#/components/pathItems/${name}` });
  const documentOf = (openapi: string, parts: any): any => ({
    openapi,
    info: { title: 'Shop', version: '1.0.0' },
    servers: [{ url: 'https://shop.example.com' }],
    ...parts,
  });
  const shop = (step: any): any =>
    arazzoWith(
      [
        simpleWorkflow({
          outputs: undefined,
          steps: [{ stepId: 'read', parameters: [{ name: 'orderId', in: 'path', value: 'x' }], ...step }],
        }),
      ],
      { sourceDescriptions: [{ name: 'shop', url: 'https://shop.example.com/openapi.json' }] },
    );
  const byPath = (pointer: string) => ({ operationPath: `{$sourceDescriptions.shop.url}${pointer}` });
  const stepOf = async (step: any, source: any): Promise<OperationStepIR> => {
    const [tool] = await fromArazzo(shop(step), { sources: { shop: source } });
    return tool.metadata.workflow!.steps[0] as OperationStepIR;
  };

  /** A source is a document, a generator, or a generator that made its tools: a step finds the same in each */
  const givenAs: Array<[string, (document: any, options?: any) => Promise<any>]> = [
    ['a document', async (document) => document],
    ['a generator', (document, options) => OpenAPIToolGenerator.fromJSON(document, options)],
    [
      'a generator that made its tools',
      async (document, options) => {
        const generator = await OpenAPIToolGenerator.fromJSON(document, options);
        await generator.generateTools();
        return generator;
      },
    ],
  ];

  const written: Array<[string, any]> = [
    ['a component', { paths: { [ORDER]: component('Order') }, components: { pathItems: { Order: item } } }],
    [
      'a chain of components',
      {
        paths: { [ORDER]: component('First') },
        components: { pathItems: { First: component('Second'), Second: component('Order'), Order: item } },
      },
    ],
    [
      'a component, with keywords beside the reference',
      {
        paths: { [ORDER]: { ...component('Order'), summary: 'One order', description: 'By its id' } },
        components: { pathItems: { Order: item } },
      },
    ],
    ['another path', { paths: { [ORDER]: { $ref: '#/paths/~1carts~1{orderId}' }, [CART]: { get: item.get } } }],
    [
      'a component, for its operation',
      { paths: { [ORDER]: { get: { $ref: '#/x-operations/read' } } }, 'x-operations': { read: item.get } },
    ],
    ['paths that are a reference', { paths: { $ref: '#/x-paths' }, 'x-paths': { [ORDER]: item } }],
  ];

  describe.each(['3.0.4', '3.1.1', '3.2.0'])('OpenAPI %s', (version) => {
    describe.each(givenAs)('given as %s', (_given, sourceOf) => {
      it.each(written)('finds the operation in %s', async (what, parts) => {
        const document = documentOf(version, parts);
        const direct = await OpenAPIToolGenerator.fromJSON(document);
        const tool = await direct.generateTool(ORDER, 'get');

        const step = await stepOf(byPath(`${POINTER}/get`), await sourceOf(document));
        expect([step.path, step.method]).toEqual([ORDER, 'get']);
        expect([step.operation.mapper, step.operation.inputSchema]).toEqual([tool.mapper, tool.inputSchema]);

        for (const operationId of ['readOrder', '$sourceDescriptions.shop.readOrder']) {
          const found = await stepOf({ operationId }, await sourceOf(document));
          // An operation written in another path is that path's
          expect([found.path, found.operationId]).toEqual([what === 'another path' ? CART : ORDER, 'readOrder']);
          expect(found.operation.mapper).toEqual(tool.mapper);
        }
      });
    });
  });

  it.each(givenAs)('finds an additional operation in a map that is a reference (%s)', async (_given, sourceOf) => {
    const parts = {
      paths: { [ORDER]: { additionalOperations: { $ref: '#/x-operations' } } },
      'x-operations': { PURGE: operation('purgeOrder') },
    };
    const source = await sourceOf(documentOf('3.2.0', parts));
    expect((await stepOf({ operationId: 'purgeOrder' }, source)).method).toBe('PURGE');
    expect((await stepOf(byPath(`${POINTER}/additionalOperations/PURGE`), source)).path).toBe(ORDER);

    // OpenAPI 3.1 has no such map
    const older = await sourceOf(documentOf('3.1.1', parts));
    await expectArazzoError(stepOf({ operationId: 'purgeOrder' }, older), /not found in any supplied source \(shop\)$/);
  });

  it.each(givenAs)('finds the operation of a Swagger 2.0 path item (%s)', async (_given, sourceOf) => {
    const get = { ...item.get, parameters: [{ name: 'orderId', in: 'path', required: true, type: 'string' }] };
    const source = await sourceOf({
      swagger: '2.0',
      info: { title: 'Shop', version: '1.0.0' },
      host: 'shop.example.com',
      paths: { [ORDER]: { $ref: '#/x-items/order' }, '/none': { $ref: '#/x-items/none' } },
      'x-items': { order: { get } },
    });
    expect((await stepOf({ operationId: 'readOrder' }, source)).path).toBe(ORDER);
    const step = await stepOf(byPath(`${POINTER}/get`), source);
    expect(step.operation.servers).toEqual([{ url: 'https://shop.example.com' }]);
    await expectArazzoError(
      stepOf(byPath('#/paths/~1none/get'), source),
      /Operation not found: GET \/none; path "\/none" .* "#\/x-items\/none" points to nothing in it$/,
    );
  });

  describe.each(givenAs)('given as %s', (_given, sourceOf) => {
    it('names the reference that leads nowhere, and still finds the other operations', async () => {
      const cases: Array<[any, string]> = [
        [
          { $ref: '#/components/pathItems/Nope' },
          'it names this document, but "#/components/pathItems/Nope" points to nothing in it',
        ],
        [component('Round'), 'the references lead round in a circle'],
        [{ $ref: '#/paths/~1orders~1{orderId}' }, 'the references lead round in a circle'],
        [{ $ref: '#/info/title' }, 'it points to "Shop", not to an object'],
      ];
      for (const [reference, reason] of cases) {
        const source = await sourceOf(
          documentOf('3.1.1', {
            paths: {
              [ORDER]: reference,
              '/carts': { get: { operationId: 'listCarts', responses: item.get.responses } },
            },
            components: { pathItems: { Round: component('Back'), Back: component('Round') } },
          }),
        );
        const note = `; path "${ORDER}" of source "shop" is a reference that was not resolved: ${reason}`;
        const message = (step: any) => stepOf(step, source).then(String, (error: ArazzoError) => error.message);

        expect(await message({ operationId: 'readOrder' })).toBe(
          `operationId "readOrder" not found in any supplied source (shop)${note}`,
        );
        expect(await message({ operationId: '$sourceDescriptions.shop.readOrder' })).toBe(
          `operationId "readOrder" not found in source "shop"${note}`,
        );
        expect(await message(byPath(`${POINTER}/get`))).toBe(
          `Failed to resolve GET ${ORDER} from source "shop": Operation not found: GET ${ORDER}${note}`,
        );
        // Nothing to add about a path that is not a reference
        expect(await message(byPath('#/paths/~1carts/post'))).toMatch(/Operation not found: POST \/carts$/);
        expect((await stepOf({ operationId: 'listCarts', parameters: [] }, source)).path).toBe('/carts');
      }
    });

    it('counts the references that lead nowhere, and names those of the source a step pins', async () => {
      const broken = await sourceOf(
        documentOf('3.1.1', {
          paths: { '/a': component('A'), '/b': component('B'), '/c': component('C') },
          components: {},
        }),
      );
      const doc = shop({ operationId: 'readOrder' });
      doc.sourceDescriptions.push({ name: 'other', url: 'https://other.example.com/openapi.json' });
      const find = (operationId: string) => {
        doc.workflows[0].steps[0].operationId = operationId;
        return fromArazzo(doc, { sources: { shop: broken, other: ordersDoc() } });
      };
      await expectArazzoError(
        find('readOrder'),
        /; path "\/a" of source "shop" is a reference that was not resolved \(and 2 more\): it names/,
      );
      await expectArazzoError(find('$sourceDescriptions.other.readOrder'), /not found in source "other"$/);
    });

    it('refuses an operationId that two paths have through one component, and finds each by its path', async () => {
      const source = await sourceOf(
        documentOf('3.1.1', {
          paths: { [ORDER]: component('Order'), [CART]: component('Order') },
          components: { pathItems: { Order: item } },
        }),
      );
      for (const operationId of ['readOrder', '$sourceDescriptions.shop.readOrder']) {
        await expectArazzoError(
          stepOf({ operationId }, source),
          /operationId "readOrder" is duplicated inside source "shop" \("GET \/orders\/\{orderId\}", "GET \/carts\/\{orderId\}"\); name the operation with an operationPath$/,
        );
      }
      expect((await stepOf(byPath(`${POINTER}/get`), source)).path).toBe(ORDER);
      expect((await stepOf(byPath('#/paths/~1carts~1{orderId}/get'), source)).path).toBe(CART);
    });

    it('refuses an operationId that a component gives to another operation too', async () => {
      const paths = Object.fromEntries(['/a', '/b', '/c'].map((name) => [name, { get: operation('readOrder') }]));
      const source = await sourceOf(
        documentOf('3.1.1', {
          paths: { [ORDER]: component('Order'), ...paths },
          components: { pathItems: { Order: item } },
        }),
      );
      await expectArazzoError(
        stepOf({ operationId: 'readOrder' }, source),
        /duplicated inside source "shop" \("GET \/orders\/\{orderId\}", "GET \/a", "GET \/b", and 1 more\)/,
      );
    });
  });

  describe('where one path repeats an operation of another', () => {
    const cart = '#/paths/~1carts~1{orderId}';
    const purge = operation('readOrder');
    /** The operation is the one of `CART`; `ORDER` has it through references */
    const repeats: Array<[string, any]> = [
      [
        'in paths that are a reference',
        {
          paths: { $ref: '#/x-paths' },
          'x-paths': { [ORDER]: { $ref: '#/x-paths/~1carts~1{orderId}' }, [CART]: item },
        },
      ],
      ['through its operation', { paths: { [ORDER]: { get: { $ref: `${cart}/get` } }, [CART]: item } }],
      [
        'through its operation, with a description of its own',
        { paths: { [ORDER]: { get: { $ref: `${cart}/get`, summary: 'Read', description: 'An order' } }, [CART]: item } },
      ],
      ['with a description of its own', { paths: { [ORDER]: { $ref: cart, description: 'An order' }, [CART]: item } }],
      [
        'through its operation, of another method',
        { paths: { [ORDER]: { get: { $ref: `${cart}/post` } }, [CART]: { post: item.get } } },
      ],
      [
        'through a component',
        { paths: { [ORDER]: component('Order'), [CART]: item }, components: { pathItems: { Order: { $ref: cart } } } },
      ],
      [
        'through the operation of a component',
        {
          paths: { [ORDER]: component('Order'), [CART]: item },
          components: { pathItems: { Order: { get: { $ref: `${cart}/get` } } } },
        },
      ],
      [
        'that has it from a component',
        { paths: { [ORDER]: { $ref: cart }, [CART]: component('Order') }, components: { pathItems: { Order: item } } },
      ],
      [
        'whose operation is one of a component',
        {
          paths: {
            [ORDER]: { get: { $ref: `${cart}/get` } },
            [CART]: { get: { $ref: '#/components/pathItems/Order/get' } },
          },
          components: { pathItems: { Order: item } },
        },
      ],
      [
        'and the operation leads back to its path',
        {
          paths: {
            [ORDER]: { $ref: cart },
            [CART]: { get: { ...item.get, callbacks: { done: { '{$url}': { $ref: cart } } } } },
          },
        },
      ],
      [
        'through an additional operation',
        {
          paths: {
            [ORDER]: { additionalOperations: { PURGE: { $ref: `${cart}/additionalOperations/PURGE` } } },
            [CART]: { additionalOperations: { PURGE: purge } },
          },
        },
      ],
      [
        'through its additional operations',
        {
          paths: {
            [ORDER]: { additionalOperations: { $ref: `${cart}/additionalOperations` } },
            [CART]: { additionalOperations: { PURGE: purge } },
          },
        },
      ],
    ];
    /** With a reference to another document, a second reader resolves the references */
    const besideAFile = (parts: any): any => {
      const paths = 'x-paths' in parts ? 'x-paths' : 'paths';
      return { ...parts, [paths]: { ...parts[paths], '/file': { $ref: './file.json' } } };
    };

    describe.each(givenAs)('given as %s', (given, sourceOf) => {
      it.each(repeats)('%s: an operationId names the one it has', async (what, parts) => {
        const sources = [await sourceOf(documentOf('3.2.0', parts))];
        if (given !== 'a document')
          sources.push(await sourceOf(documentOf('3.2.0', besideAFile(parts)), { secureDefaults: true }));
        for (const source of sources) {
          for (const operationId of ['readOrder', '$sourceDescriptions.shop.readOrder']) {
            expect((await stepOf({ operationId }, source)).path).toBe(CART);
          }
          const key = what.includes('additional') ? 'additionalOperations/PURGE' : 'get';
          expect((await stepOf(byPath(`${POINTER}/${key}`), source)).path).toBe(ORDER);
        }
      });

      it('refuses the operationId when a third path has the operation of the component too', async () => {
        const parts = {
          paths: {
            [ORDER]: { $ref: cart },
            [CART]: component('Order'),
            '/all/{orderId}': { get: { $ref: '#/components/pathItems/Order/get' } },
          },
          components: { pathItems: { Order: item } },
        };
        await expectArazzoError(
          stepOf({ operationId: 'readOrder' }, await sourceOf(documentOf('3.1.1', parts))),
          /duplicated inside source "shop" \("GET \/carts\/\{orderId\}", "GET \/all\/\{orderId\}"\)/,
        );
      });
    });

    it.each(givenAs)('in a Swagger 2.0 document (%s)', async (_given, sourceOf) => {
      const schema = {
        type: 'object',
        properties: { id: { type: 'string' }, parent: { $ref: '#/definitions/Order' } },
      };
      const parameters = [
        { name: 'orderId', in: 'path', required: true, type: 'string' },
        { name: 'order', in: 'body', schema: { $ref: '#/definitions/Order' } },
      ];
      const source = await sourceOf({
        swagger: '2.0',
        info: { title: 'Shop', version: '1.0.0' },
        consumes: ['application/json'],
        definitions: { Order: schema },
        paths: { [ORDER]: { $ref: cart }, [CART]: { post: { ...item.get, parameters } } },
      });
      expect((await stepOf({ operationId: 'readOrder' }, source)).path).toBe(CART);
      expect((await stepOf(byPath(`${POINTER}/post`), source)).path).toBe(ORDER);
    });

    it('named by its place in `paths`, which is a reference, as a reader of several documents resolves it', async () => {
      const parts = { paths: { $ref: '#/x-paths' }, 'x-paths': { [ORDER]: { $ref: cart }, [CART]: item } };
      const source = await OpenAPIToolGenerator.fromJSON(documentOf('3.1.1', besideAFile(parts)), {
        secureDefaults: true,
      });
      expect((await stepOf({ operationId: 'readOrder' }, source)).path).toBe(CART);
      expect((await stepOf(byPath(`${POINTER}/get`), source)).path).toBe(ORDER);
    });

    it('goes by the document its owner changed since', async () => {
      const changed = async (change: (get: any, paths: any) => void) => {
        const generator = await OpenAPIToolGenerator.fromJSON(
          documentOf('3.1.1', { paths: { [ORDER]: { $ref: cart }, [CART]: item } }),
        );
        await generator.generateTools();
        const paths: any = generator.getDocument().paths;
        change(paths[CART].get, paths);
        return generator;
      };
      const both = /duplicated inside source "shop" \("GET \/orders\/\{orderId\}", "GET \/carts\/\{orderId\}"\)/;
      const find = { operationId: 'readOrder' };

      // The two paths hold one operation, so a change of it is a change of both
      expect((await stepOf(find, await changed((get) => (get.parameters[0].description = 'Another')))).path).toBe(CART);
      const other = { get: { ...operation('readOrder'), deprecated: true } };
      await expectArazzoError(stepOf(find, await changed((_get, paths) => (paths[CART] = other))), both);
      // Replaced by an operation that is the same
      expect(
        (await stepOf(find, await changed((_get, paths) => (paths[CART] = { get: operation('readOrder') })))).path,
      ).toBe(CART);
      // The path that had it has it no more
      const renamed = (get: any, paths: any) => (paths[CART] = { get: { ...get, operationId: 'readCart' } });
      expect((await stepOf(find, await changed(renamed))).path).toBe(ORDER);
      expect((await stepOf(find, await changed((_get, paths) => delete paths[CART]))).path).toBe(ORDER);
    });
  });

  it('says why a path of paths that are a reference has no operation', async () => {
    const source = documentOf('3.1.1', {
      paths: { $ref: '#/x-paths' },
      'x-paths': { [ORDER]: { $ref: '#/x-paths/~1nope' }, [CART]: { $ref: '#/paths/~1orders~1{orderId}' } },
    });
    await expectArazzoError(
      stepOf(byPath(`${POINTER}/get`), source),
      /: it names this document, but "#\/x-paths\/~1nope" points to nothing in it$/,
    );
    await expectArazzoError(
      stepOf(byPath('#/paths/~1carts~1{orderId}/get'), source),
      /its pointer goes through another \$ref \(at "#\/paths"\), which is not followed$/,
    );
    // Neither is known of paths that lead nowhere
    await expectArazzoError(
      stepOf({ operationId: 'readOrder' }, documentOf('3.1.1', { paths: { $ref: '#/x-paths' } })),
      /\(shop\)$/,
    );
  });

  it('dereferences a generator once, and leaves the given document as it was', async () => {
    const document = documentOf('3.1.1', written[0][1]);
    const before = structuredClone(document);
    const generator = await OpenAPIToolGenerator.fromJSON(document);
    await stepOf({ operationId: 'readOrder' }, generator);
    const read = generator.getDocument();
    expect(read.paths[ORDER]).toEqual(item);

    await stepOf({ operationId: 'readOrder' }, generator);
    await generator.generateTools();
    expect(generator.getDocument()).toBe(read);
    expect(document).toEqual(before);
  });

  it.each(givenAs.slice(1))(
    'finds what only the reader of several documents resolves (%s)',
    async (_given, sourceOf) => {
      const source = await sourceOf(
        documentOf('3.1.1', {
          paths: {
            // Keywords beside the reference are kept, and a pointer goes on through another reference
            [ORDER]: { $ref: '#/paths/~1carts~1{orderId}', get: operation('readOwnOrder') },
            [CART]: { get: item.get },
            '/through/{orderId}': { $ref: '#/x-through/order' },
            '/file': { $ref: './file.json' },
          },
          'x-through': { $ref: '#/x-items' },
          'x-items': { order: { get: operation('readThrough') } },
        }),
        { secureDefaults: true },
      );
      expect((await stepOf({ operationId: 'readOwnOrder' }, source)).path).toBe(ORDER);
      expect((await stepOf({ operationId: 'readOrder' }, source)).path).toBe(CART);
      expect((await stepOf({ operationId: 'readThrough' }, source)).path).toBe('/through/{orderId}');
      await expectArazzoError(
        stepOf(byPath('#/paths/~1through~1{orderId}/post'), source),
        /Operation not found: POST \/through\/\{orderId\}$/,
      );
    },
  );

  it('passes on why a source cannot be dereferenced: a document that contains itself', async () => {
    const generator = await OpenAPIToolGenerator.fromYAML(
      [
        'openapi: 3.1.0',
        'info: { title: Shop, version: 1.0.0 }',
        'x-loop: &loop { self: *loop }',
        "paths: { /orders: { $ref: '#/x-items/orders' } }",
        'x-items: { orders: { get: { operationId: listOrders } } }',
      ].join('\n'),
    );
    const failure = await stepOf({ operationId: 'listOrders' }, generator).catch((error: Error) => error);
    expect(failure).toMatchObject({ name: 'ParseError' });
    // As its generation says
    await expect(generator.generateTools()).rejects.toThrow((failure as Error).message);
  });

  it('says when a source does not dereference', async () => {
    const generator = await OpenAPIToolGenerator.fromJSON(
      documentOf('3.1.1', {
        paths: { [ORDER]: component('Order'), '/file': { $ref: './file.json' } },
        components: { pathItems: { Order: item } },
      }),
      { dereference: false },
    );
    expect((await generator.generateTools()).length).toBe(0);
    for (const pointer of [POINTER, '#/paths/~1file']) {
      await expectArazzoError(
        stepOf(byPath(`${pointer}/get`), generator),
        /of source "shop" is a reference that was not resolved: dereference is false$/,
      );
    }
  });

  it.each(givenAs.slice(1))(
    'reads them the same beside a reference to another document (%s)',
    async (_given, sourceOf) => {
      const source = await sourceOf(
        documentOf('3.1.1', {
          paths: {
            [ORDER]: { $ref: '#/paths/~1carts~1{orderId}' },
            [CART]: { get: item.get },
            '/round': component('Round'),
            '/file': { $ref: './file.json' },
          },
          components: { pathItems: { Round: component('Round') } },
        }),
        { secureDefaults: true },
      );
      expect((await stepOf({ operationId: 'readOrder' }, source)).path).toBe(CART);
      expect((await stepOf(byPath(`${POINTER}/get`), source)).path).toBe(ORDER);
      await expectArazzoError(
        stepOf(byPath('#/paths/~1round/get'), source),
        /is a reference that was not resolved: the references lead round in a circle$/,
      );
      // Left by secureDefaults, which reads no other document
      await expectArazzoError(stepOf(byPath('#/paths/~1file/get'), source), /; path "\/file" .* was not resolved$/);
    },
  );
});

describe('fromArazzo over a Swagger 2.0 source', () => {
  /** The pets API of `petstoreDoc`, written in Swagger 2.0, with a `trace` operation 2.0 does not have. */
  const swaggerPets = (): any => ({
    swagger: '2.0',
    info: { title: 'Pets', version: '1.0.0' },
    host: 'pets.example.com',
    schemes: ['https'],
    securityDefinitions: { petAuth: { type: 'apiKey', name: 'X-Key', in: 'header' } },
    paths: {
      '/pets': {
        post: {
          operationId: 'createPet',
          security: [{ petAuth: [] }],
          parameters: [{ name: 'pet', in: 'body', schema: { type: 'object', properties: { name: { type: 'string' } } } }],
          responses: { '201': { description: 'Created' } },
        },
        trace: { operationId: 'tracePets', responses: { '200': { description: 'OK' } } },
      },
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true, type: 'string' }],
          responses: { '200': { description: 'OK', schema: { type: 'object', properties: { id: { type: 'string' } } } } },
        },
      },
    },
  });
  const flow = (steps: any[]): any => arazzoWith([simpleWorkflow({ outputs: undefined, steps })]);

  it('finds its operations by operationId and by pointer, and builds them from the converted document', async () => {
    const doc = flow([
      { stepId: 'read', operationId: 'getPet', parameters: [{ name: 'petId', in: 'path', value: '$inputs.petId' }] },
      { stepId: 'create', operationPath: '{$sourceDescriptions.pets.url}#/paths/~1pets/post', requestBody: { payload: { name: 'x' } } },
    ]);
    const [tool] = await fromArazzo(doc, { sources: { pets: swaggerPets() } });
    const [read, create] = tool.metadata.workflow!.steps as OperationStepIR[];
    expect([read.path, read.method, read.operationId]).toEqual(['/pets/{petId}', 'get', 'getPet']);
    expect([create.path, create.method]).toEqual(['/pets', 'post']);
    // The same operation, read from the API written in OpenAPI 3.0
    const direct = await (await OpenAPIToolGenerator.fromJSON(petstoreDoc())).generateTool('/pets/{petId}', 'get');
    expect(read.operation.inputSchema).toEqual(direct.inputSchema);
    expect(read.operation.servers).toEqual([{ url: 'https://pets.example.com' }]);
    expect(create.operation.mapper.map((m) => [m.key, m.type])).toEqual([
      ['name', 'body'],
      ['X-Key', 'header'],
    ]);
  });

  it('does not index an operation Swagger 2.0 does not have', async () => {
    await expectArazzoError(
      fromArazzo(flow([{ stepId: 't', operationId: 'tracePets' }]), { sources: { pets: swaggerPets() } }),
      /operationId "tracePets" not found in any supplied source/,
    );
    await expectArazzoError(
      fromArazzo(flow([{ stepId: 't', operationPath: '{$sourceDescriptions.pets.url}#/paths/~1pets/trace' }]), {
        sources: { pets: swaggerPets() },
      }),
      /Failed to resolve TRACE \/pets from source "pets": Operation not found: TRACE \/pets/,
    );
  });

  it('reports a source loaded with dereference: false through the step that needs it', async () => {
    await expectArazzoError(
      fromArazzo(flow([{ stepId: 'read', operationId: 'getPet' }]), {
        sources: { pets: swaggerPets() },
        loadOptions: { dereference: false },
      }),
      /Failed to resolve GET \/pets\/\{petId\} from source "pets": A Swagger 2.0 document needs LoadOptions.dereference: true/,
    );
  });
});
