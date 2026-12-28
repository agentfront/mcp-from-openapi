/**
 * What one run may make: a `generateTools()`, `generateTool()` or `score()`, or a `fromArazzo()`. A small document can
 * name one schema, or one long text, in thousands of operations, and each tool holds it for itself.
 *
 * @module
 */
import { applyTargetRules, inlineWithin, inliningBudget, type ClientTarget } from './client-targets';
import { SchemaError } from './errors';
import { measure } from './json-copy';
import { once } from './once';
import {
  DEFAULT_MAX_SCHEMA_NODES,
  SECURE_MAX_TOTAL_SCHEMA_NODES,
  positiveOr,
  resolveSchemaLimits,
  truncateWithin,
  truncationBudget,
} from './schema-builder';
import type { JsonSchema, McpOpenAPITool } from './types';

/**
 * The nodes a run may visit and copy to make its schemas, kept or not, for each node its tools may hold: one over
 * `maxSchemaNodes` is tried at several depths. Stripe's API takes 3.5 for each node its tools hold, and 5.4 with
 * `maxSchemaDepth: 20`; the others we know take less.
 */
const WORK_PER_NODE = 6;

/**
 * The characters of text the tools may hold, for each node they may hold. The most we know are the 240 million of
 * Stripe's API with type declarations, and `JSON.stringify` makes no text of more than 536 million.
 */
const TEXT_PER_NODE = 50;

/**
 * The schema nodes the tools may hold by default, for each character of the document as JSON. The most we know are the
 * 2.4 of Microsoft Graph, whose tools also hold the most text: 211 characters for each. Other APIs come to 1.4 and 38.
 */
const NODES_PER_CHARACTER = 6;

/**
 * The least a run may work, and its tools may hold beside their schemas, whatever `maxTotalSchemaNodes` says: a small one
 * is about the schemas
 */
export const LEAST_NODES = 3_000_000;

/** Errors that end a whole run instead of one tool */
const runFailures = new WeakSet<object>();

/** Whether `error` ends a whole run instead of one tool */
export function isRunFailure(error: unknown): boolean {
  return runFailures.has(error as object);
}

/**
 * How long the JSON of `document` is, each object that is there several times counted once: about what its author wrote.
 * Its texts and names count with their quotes and comma, anything else as three characters.
 */
export function documentLength(document: object): number {
  const seen = new Set<object>([document]);
  const objects = [document];
  let length = 0;
  for (let object = objects.pop(); object !== undefined; object = objects.pop()) {
    if (!Array.isArray(object)) for (const name of Object.keys(object)) length += name.length + 3;
    for (const value of Object.values(object)) {
      length += typeof value === 'string' ? value.length + 3 : 3;
      if (typeof value !== 'object' || value === null || seen.has(value)) continue;
      seen.add(value);
      objects.push(value);
    }
  }
  return length;
}

const lengths = new WeakMap<object, number>();

/**
 * `maxTotalSchemaNodes` when the host gives none. That of `secureDefaults` holds the 300 to 500 tools of an API whose
 * schemas contain themselves, each of which fills `maxSchemaNodes`, and takes up to 1.7 GB. Without `secureDefaults` it is
 * more for a long document, and as many times more as the host raised `maxSchemaNodes`.
 */
function defaultMaxNodes(documents: readonly object[], secureDefaults: boolean, maxSchemaNodes: number): number {
  if (secureDefaults) return SECURE_MAX_TOTAL_SCHEMA_NODES;
  let length = 0;
  for (const document of documents) {
    let own = lengths.get(document);
    if (own === undefined) lengths.set(document, (own = documentLength(document)));
    length += own;
  }
  const nodes = Math.max(SECURE_MAX_TOTAL_SCHEMA_NODES, NODES_PER_CHARACTER * length);
  return nodes * Math.max(1, maxSchemaNodes / DEFAULT_MAX_SCHEMA_NODES);
}

/**
 * Counts what a run makes against `maxTotalSchemaNodes` (`Infinity`: nothing is counted). The work, the text and what
 * the tools hold beside their schemas have limits that follow from it, and from `LEAST_NODES` when that is more. Past a limit the whole run ends with a
 * `SchemaError`.
 */
export class RunBudget {
  private readonly maxValues: number;
  private readonly maxWork: number;
  private readonly maxText: number;
  private nodes = 0;
  /** `nodes`, with what the tools hold beside their schemas */
  private values = 0;
  private work = 0;
  private text = 0;
  /** The part of `text` that the tool at hand holds */
  private held = 0;

  constructor(private readonly maxNodes: number) {
    this.maxValues = Math.max(maxNodes, LEAST_NODES);
    this.maxWork = this.maxValues * WORK_PER_NODE;
    this.maxText = this.maxValues * TEXT_PER_NODE;
  }

  /** The next tool is made: what the one before holds stays counted, also when it was not finished */
  next(): void {
    this.held = 0;
  }

  /** `step()`, with the nodes it charges `budget` counted as work, also when it fails */
  counting<T>(budget: { readonly nodes: number }, step: () => T): T {
    try {
      return step();
    } finally {
      this.work += budget.nodes;
      if (this.work > this.maxWork) {
        this.stop(
          `Making the schemas of the tools took more than ${this.maxWork} nodes, which maxTotalSchemaNodes limits too`,
        );
      }
    }
  }

  /** `SchemaBuilder.truncateDepth`, with the nodes it copies counted, also when it fails */
  truncate(schema: JsonSchema, maxDepth: number, maxNodes: number): JsonSchema {
    const budget = truncationBudget(maxNodes);
    return this.counting(budget, () => truncateWithin(schema, maxDepth, budget));
  }

  /** `applyClientTarget`, with what it copies counted, also when it fails, and the text before variants are described with it */
  applyTarget(schema: JsonSchema, target: ClientTarget, maxNodes: number): JsonSchema {
    const budget = inliningBudget(maxNodes);
    const inlined = this.counting(budget, () => inlineWithin(schema, budget));
    this.hold(inlined);
    return applyTargetRules(inlined, target);
  }

  /** The tool at hand holds the text of `parts`. Asked before more is written from it: a declaration, a description */
  hold(...parts: unknown[]): void {
    if (this.maxNodes !== Infinity) this.holdText(measure(parts).text);
  }

  /** `tool` is made, and kept */
  keep(tool: McpOpenAPITool): void {
    if (this.maxNodes === Infinity) return;
    const { inputSchema, outputSchema, metadata, ...rest } = tool;
    const { responseStream, workflow, ...described } = metadata;
    const schemas = measure([inputSchema, outputSchema, responseStream?.itemSchema, workflow?.inputSchema]);
    if ((this.nodes += schemas.nodes) > this.maxNodes) {
      this.stop(`The generated tools hold more than ${this.maxNodes} schema nodes (maxTotalSchemaNodes)`);
    }
    // Its name, its texts, its mapper, and what it says of servers, security and extensions
    const steps = workflow?.steps.map((step) => ({ ...step, operation: undefined }));
    const others = measure([rest, described, workflow && { ...workflow, inputSchema: undefined, steps }]);
    this.holdValues(schemas.nodes + others.nodes);
    let text = schemas.text + others.text;
    // The steps of one operation share it, and each has it once the tool is JSON
    const sizeOf = once((part: unknown) => measure([part]));
    for (const step of workflow?.steps ?? []) {
      if (step.kind !== 'operation') continue;
      for (const part of Object.values(step.operation)) {
        const size = sizeOf(part);
        this.holdValues(size.nodes);
        text += size.text;
      }
    }
    this.holdText(text);
    this.next();
  }

  private holdValues(values: number): void {
    if ((this.values += values) <= this.maxValues) return;
    this.stop(`The generated tools hold more than ${this.maxValues} values, which maxTotalSchemaNodes limits too`);
  }

  private holdText(text: number): void {
    this.text += Math.max(0, text - this.held);
    this.held = Math.max(this.held, text);
    if (this.text <= this.maxText) return;
    this.stop(
      `The generated tools hold more than ${this.maxText} characters of text, which maxTotalSchemaNodes limits too`,
      'set maxDescriptionLength',
    );
  }

  private stop(message: string, advice = 'lower maxSchemaDepth or maxSchemaNodes'): never {
    const error = new SchemaError(
      `${message}; generation stops. Filter the operations, ${advice}, or raise maxTotalSchemaNodes.`,
      { maxTotalSchemaNodes: this.maxNodes },
    );
    runFailures.add(error);
    throw error;
  }
}

const shared = new WeakMap<object, RunBudget>();

/**
 * The budget of a run with `options` over `documents`: a new one, or the one they have (`shareRunBudget`). An option that
 * is no positive number is none.
 */
export function runBudget(
  options: { maxTotalSchemaNodes?: number; maxSchemaNodes?: number },
  secureDefaults: boolean,
  documents: readonly object[],
): RunBudget {
  const known = shared.get(options);
  if (known !== undefined) return known;
  const given = positiveOr(options.maxTotalSchemaNodes, 0);
  return new RunBudget(given > 0 ? given : defaultMaxNodes(documents, secureDefaults, resolveSchemaLimits(options).maxNodes));
}

/** Makes every `generateTool` with these `options` a part of the run that has `budget`: the operations of a workflow */
export function shareRunBudget(options: object, budget: RunBudget): void {
  shared.set(options, budget);
}
