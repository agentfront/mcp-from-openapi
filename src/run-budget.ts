/**
 * What one run may make: a `generateTools()`, `generateTool()` or `score()`, or a `fromArazzo()`. A small document can
 * name one schema, or one long text, in thousands of operations, and each tool holds it for itself.
 *
 * @module
 */
import { applyTargetRules, inlineWithin, inliningBudget, type ClientTarget } from './client-targets';
import { SchemaError } from './errors';
import { measure } from './json-copy';
import {
  SECURE_MAX_TOTAL_SCHEMA_NODES,
  resolveMaxTotalSchemaNodes,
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

/** Errors that end a whole run instead of one tool */
const runFailures = new WeakSet<object>();

/** Whether `error` ends a whole run instead of one tool */
export function isRunFailure(error: unknown): boolean {
  return runFailures.has(error as object);
}

/**
 * Counts what a run makes against `maxTotalSchemaNodes` (`Infinity`: nothing is counted). The work and the text have
 * limits that follow from it, never below those of `secureDefaults`: a small one says what the tools may hold, and
 * not how much is trimmed from them. Past a limit the whole run ends with a `SchemaError`.
 */
export class RunBudget {
  private readonly maxWork: number;
  private readonly maxText: number;
  private nodes = 0;
  private work = 0;
  private text = 0;
  /** The part of `text` that the tool at hand holds */
  private held = 0;

  constructor(private readonly maxNodes: number) {
    const base = Math.max(maxNodes, SECURE_MAX_TOTAL_SCHEMA_NODES);
    this.maxWork = base * WORK_PER_NODE;
    this.maxText = base * TEXT_PER_NODE;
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
    const { responseStream, workflow, typescript } = tool.metadata;
    const { nodes, text } = measure([
      tool.inputSchema,
      tool.outputSchema,
      responseStream?.itemSchema,
      workflow?.inputSchema,
    ]);
    if ((this.nodes += nodes) > this.maxNodes) {
      this.stop(`The generated tools hold more than ${this.maxNodes} schema nodes (maxTotalSchemaNodes)`);
    }
    this.holdText(text + measure([tool.title, tool.description, typescript]).text);
    this.next();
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

/** The budget of a run with `options`: a new one, or the one they have (`shareRunBudget`) */
export function runBudget(options: { maxTotalSchemaNodes?: number }, secureDefaults: boolean): RunBudget {
  return shared.get(options) ?? new RunBudget(resolveMaxTotalSchemaNodes(options.maxTotalSchemaNodes, secureDefaults));
}

/** Makes every `generateTool` with these `options` a part of the run that has `budget`: the operations of a workflow */
export function shareRunBudget(options: object, budget: RunBudget): void {
  shared.set(options, budget);
}
