import { jsonLength } from './json-length';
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

/** Up to how many characters the length a text has as JSON is remembered: V8 tells longer ones of one length apart by reading them */
const REMEMBERED_TEXT = 10_000;

/** The characters of longer texts read for one tool, and for one tool set. Past it the escapes of the rest are not counted */
const READ_FOR_TOOL = 1_000_000;
const READ_FOR_SET = 10_000_000;

/** The length of a text as JSON, quotes and escapes included, each text read once: one can be in every property of every tool */
function writtenLength(allowance: number): (text: string) => number {
  const known = new Map<string, number>();
  let unread = allowance;
  return (text) => {
    if (text.length > REMEMBERED_TEXT) {
      unread -= text.length;
      return unread < 0 ? text.length + 2 : JSON.stringify(text).length;
    }
    let length = known.get(text);
    if (length === undefined) known.set(text, (length = JSON.stringify(text).length));
    return length;
  };
}

/** `ceil(chars / 4)`: the common average for JSON-heavy English text */
const tokensOf = (characters: number): number => Math.ceil(characters / 4);

/**
 * The tokens of a value as JSON, without what escapes add: under 1% for all tools of a real API. It asks a text for its
 * length and does not read it: one endless text of a document can be in every property of every tool, and takes minutes
 * to read. For a value of any depth; one that holds itself is a `TypeError`, as for `JSON.stringify`. Internal.
 */
export function estimateJsonTokens(root: unknown): number {
  return tokensOf(jsonLength(root, (text) => text.length + 2));
}

/** `estimateToolTokens`, with `textLength` for the texts of the tool */
function toolTokens(tool: McpOpenAPITool, textLength: (text: string) => number): number {
  const { name, title, description, annotations, inputSchema, outputSchema } = tool;
  // One that is `undefined` is left out, as JSON leaves it out
  return tokensOf(jsonLength({ name, title, description, annotations, inputSchema, outputSchema }, textLength));
}

/**
 * Estimate the context-window cost of ONE tool definition — the fields a
 * client advertises to the model (name, title, description, annotations,
 * input/output schemas), serialized as JSON.
 *
 * The estimate is `ceil(chars / 4)` — the common BPE average for JSON-heavy
 * English text. It is a sizing signal for curation decisions, not a
 * tokenizer: real counts vary by model within roughly ±20%. The tool is not
 * written: a text or a part it holds in many places is read once, and of texts
 * over 10,000 characters only the first million is read for escapes.
 */
export function estimateToolTokens(tool: McpOpenAPITool): number {
  return toolTokens(tool, writtenLength(READ_FOR_TOOL));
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

  const textLength = writtenLength(READ_FOR_SET);
  const perTool = tools
    .map((tool) => ({ name: tool.name, tokens: toolTokens(tool, textLength) }))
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
