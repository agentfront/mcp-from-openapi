import type { McpOpenAPITool } from './types';

/**
 * Per-tool token estimate for the definition a client ships to the model.
 */
export interface ToolTokenEstimate {
  name: string;
  /** Estimated tokens for the full advertised definition */
  tokens: number;
}

/**
 * Context-budget report for a generated tool set.
 */
export interface ToolSetReport {
  toolCount: number;
  /** Sum of all per-tool estimates */
  estimatedTokens: number;
  /** Every tool, heaviest first */
  perTool: ToolTokenEstimate[];
  /** Human-readable budget warnings (empty when the set is comfortably sized) */
  warnings: string[];
}

/**
 * Thresholds for {@link analyzeToolSet} warnings.
 */
export interface AnalyzeToolSetOptions {
  /**
   * Estimated-token budget for the whole tool set before a warning fires.
   * ~1,000 tokens per tool is typical; ecosystem guidance flags pain beyond
   * ~10K tokens of definitions.
   * @default 10000
   */
  tokenBudget?: number;

  /**
   * Tool count beyond which model selection accuracy measurably degrades
   * (public evaluations put the cliff at ~30-40 tools).
   * @default 40
   */
  maxRecommendedTools?: number;

  /**
   * Per-tool estimate that marks a single tool as disproportionately heavy.
   * @default 2000
   */
  perToolWarning?: number;
}

/** Before an object on the stack of `estimateJsonTokens`: all it holds has been read */
const END = Symbol('end');

/**
 * `ceil(chars / 4)` of a value as JSON, without what escapes add: under 1%
 * for all tools of a real API. It asks a text for its length and does not read
 * it: one endless text of a document can be in every property of every tool,
 * and takes minutes to read. For a tree of any depth; a value that holds
 * itself is a `TypeError`, as for `JSON.stringify`. Internal.
 */
export function estimateJsonTokens(root: unknown): number {
  let length = 0;
  const pending: unknown[] = [root];
  /** The objects that hold the value read now */
  const holders = new Set<unknown>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === END) {
      holders.delete(pending.pop());
    } else if (typeof value === 'string') {
      length += value.length + 2;
    } else if (typeof value !== 'object' || value === null) {
      length += String(value).length;
    } else {
      if (holders.has(value)) throw new TypeError('A value that holds itself cannot be written as JSON');
      holders.add(value);
      pending.push(value, END);
      // `[1,2]` and `{"a":1}`: one character to open, and one after each part
      const isList = Array.isArray(value);
      let parts = 0;
      for (const [key, part] of isList ? value.entries() : Object.entries(value)) {
        if (part === undefined) continue;
        parts++;
        if (!isList) length += (key as string).length + 3;
        pending.push(part);
      }
      length += Math.max(2, parts + 1);
    }
  }
  return Math.ceil(length / 4);
}

/**
 * Estimate the context-window cost of ONE tool definition — the fields a
 * client advertises to the model (name, title, description, annotations,
 * input/output schemas), serialized as JSON.
 *
 * The estimate is `ceil(chars / 4)` — the common BPE average for JSON-heavy
 * English text. It is a sizing signal for curation decisions, not a
 * tokenizer: real counts vary by model within roughly ±20%.
 */
export function estimateToolTokens(tool: McpOpenAPITool): number {
  const advertised = {
    name: tool.name,
    ...(tool.title !== undefined && { title: tool.title }),
    description: tool.description,
    ...(tool.annotations !== undefined && { annotations: tool.annotations }),
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema !== undefined && { outputSchema: tool.outputSchema }),
  };
  try {
    return Math.ceil(JSON.stringify(advertised).length / 4);
  } catch (error) {
    // Longer than a string can be: one long text that many properties share
    if (error instanceof RangeError) return estimateJsonTokens(advertised);
    throw error;
  }
}

/**
 * Analyze a generated tool set's context-window bill: per-tool estimates
 * (heaviest first), the total, and curation warnings when the set crosses
 * the thresholds where agent accuracy is known to degrade.
 *
 * ```ts
 * const report = analyzeToolSet(await generator.generateTools());
 * report.warnings.forEach((w) => console.warn(w));
 * ```
 */
export function analyzeToolSet(tools: McpOpenAPITool[], options: AnalyzeToolSetOptions = {}): ToolSetReport {
  const tokenBudget = options.tokenBudget ?? 10000;
  const maxRecommendedTools = options.maxRecommendedTools ?? 40;
  const perToolWarning = options.perToolWarning ?? 2000;

  const perTool = tools
    .map((tool) => ({ name: tool.name, tokens: estimateToolTokens(tool) }))
    .sort((a, b) => b.tokens - a.tokens || (a.name < b.name ? -1 : 1));

  const estimatedTokens = perTool.reduce((sum, entry) => sum + entry.tokens, 0);
  const warnings: string[] = [];

  if (tools.length > maxRecommendedTools) {
    warnings.push(
      `${tools.length} tools exceeds the ~${maxRecommendedTools}-tool range where model selection accuracy degrades — curate with filters (tags, paths, readOnlyOnly) or split into focused servers.`,
    );
  }

  if (estimatedTokens > tokenBudget) {
    warnings.push(
      `Estimated ${estimatedTokens} tokens of tool definitions exceeds the ${tokenBudget}-token budget — trim schemas (maxSchemaDepth, maxProperties) or reduce the tool count.`,
    );
  }

  const heavy = perTool.filter((entry) => entry.tokens > perToolWarning);
  if (heavy.length > 0) {
    warnings.push(
      `${heavy.length} tool(s) exceed ${perToolWarning} tokens each (${heavy
        .slice(0, 3)
        .map((entry) => `${entry.name}: ~${entry.tokens}`)
        .join(', ')}${heavy.length > 3 ? ', …' : ''}) — consider schema trimming for these.`,
    );
  }

  return { toolCount: tools.length, estimatedTokens, perTool, warnings };
}
