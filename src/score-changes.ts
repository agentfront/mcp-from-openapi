import type { ScoreIssue, ScoreReport, ToolScore } from './score';

/** An issue that one of two reports has, or both. */
export interface ScoreChange extends ScoreIssue {
  /** The tool that has it, as `after` has it. Absent for `no-tool`, and for an issue about the whole document. */
  name?: string;
  /** Its operation. Absent for an issue about the whole document. */
  method?: string;
  path?: string;
  pointer?: string;
  /** For an issue in `open`: what it cost in `before` */
  pointsBefore?: number;
}

/** What changed between two reports of `OpenAPIToolGenerator.score` (`compareScores`). */
export interface ScoreChanges {
  /**
   * Whether both follow the same rules (`rubricVersion`). If not, an issue
   * can be new or solved although nothing changed in the document, and the
   * gain says little.
   */
  sameRules: boolean;
  /** Points the score won since `before`; below zero when it lost some */
  gain: number;
  /** The issues of `after` that `before` does not have. Those of the whole document come first, then most points first, in all three lists. */
  new: ScoreChange[];
  /** The issues `before` has and `after` does not. Not those of an operation that is gone, or makes no tool any more: nothing says they are solved. */
  solved: ScoreChange[];
  /** The issues both have */
  open: ScoreChange[];
  /** The operations `before` does not have (JSON Pointers) */
  added: string[];
  /** The operations `after` does not have any more (JSON Pointers) */
  removed: string[];
}

type Key = (tool: ToolScore) => string | undefined;
const placeOf: Key = ({ method, path }) => JSON.stringify([method, path]);
const nameOf: Key = ({ name }) => name;

/** A version in a path: `v1`, `v2beta1`, `3`, `1.1`, `2024-01-01` */
const VERSION = /^(?:v\d[\w.-]*|\d{1,2}(?:\.\d+)*|\d{4}-\d\d(?:-\d\d[\w.-]*)?)$/i;
/** The place without its version and the names in it: `/v2/orders/{orderId}` was `/v1/orders/{id}` */
const looseOf: Key = ({ method, path }) => {
  const parts = path.split('/').filter((part) => !VERSION.test(part));
  return method && JSON.stringify([method, parts.join('/').replace(/\{[^{}]*\}/g, '{}')]);
};

/** The ways to find an operation again, the surest first: what it has to be in `before` and in `after` */
const KEYS: ReadonlyArray<readonly [was: Key, is: Key]> = [
  [placeOf, placeOf],
  // Once a path is read, its one entry was each of its operations
  [({ method, path }) => (method === undefined ? path : undefined), ({ path }) => path],
  [nameOf, nameOf],
  // Without an `operationId` the name is made of the method and the path, and changes with it
  [looseOf, looseOf],
];

/** For each operation of `after` the one of `before` it was, if any */
function findAgain(before: ToolScore[], after: ToolScore[]): Map<ToolScore, ToolScore> {
  const found = new Map<ToolScore, ToolScore>();
  for (const [keyBefore, keyAfter] of KEYS) {
    const taken = new Set(found.values());
    const left = new Map(before.flatMap((tool) => (taken.has(tool) ? [] : [[keyBefore(tool), tool]])));
    left.delete(undefined);
    for (const tool of after) {
      const key = keyAfter(tool);
      const was = found.has(tool) ? undefined : left.get(key);
      if (was === undefined) continue;
      found.set(tool, was);
      // The entry of a path was each of its operations, and any other was one
      if (was.method !== undefined) left.delete(key);
    }
  }
  return found;
}

/** Issues of the whole document first, then most points first */
function documentFirst(a: ScoreChange, b: ScoreChange): number {
  return Number(a.pointer !== undefined) - Number(b.pointer !== undefined) || b.points - a.points;
}

/**
 * What is new, solved and still open since an earlier report, to show or to
 * refuse in CI:
 *
 * ```ts
 * const changes = compareScores(await before.score(), await after.score());
 * if (changes.new.length > 0) process.exitCode = 1;
 * ```
 *
 * Score both with the same options. An operation is the same when its method
 * and path are, or else the name of its tool, or else its path without the
 * version and the names of its parameters. So an issue is still open after a
 * new `operationId` or a move from `/v1` to `/v2`. The reports can come from
 * `JSON.parse`.
 */
export function compareScores(before: ScoreReport, after: ScoreReport): ScoreChanges {
  const changes: Record<'new' | 'solved' | 'open', ScoreChange[]> = { new: [], solved: [], open: [] };
  const compare = (was: ScoreIssue[], is: ScoreIssue[], operation: Partial<ScoreChange> = {}): void => {
    // A tool has each code once, and so has the document
    const old = new Map(was.map((issue) => [issue.code, issue]));
    for (const issue of is) {
      const { points: pointsBefore } = old.get(issue.code) ?? {};
      if (pointsBefore === undefined) changes.new.push({ ...issue, ...operation });
      else changes.open.push({ ...issue, ...operation, pointsBefore });
      old.delete(issue.code);
    }
    // What else an operation lacks shows only when it makes a tool
    if (is.some(({ code }) => code === 'no-tool')) return;
    for (const issue of old.values()) changes.solved.push({ ...issue, ...operation });
  };

  compare(before.issues, after.issues);
  const found = findAgain(before.tools, after.tools);
  for (const tool of after.tools) {
    const { name, method, path, pointer, issues } = tool;
    const operation = { ...(name !== undefined && { name }), ...(method !== undefined && { method }), path, pointer };
    compare(found.get(tool)?.issues ?? [], issues, operation);
  }
  for (const list of Object.values(changes)) list.sort(documentFirst);

  const kept = new Set(found.values());
  // Nothing says which operations a path has whose `$ref` was not read
  const unread = new Set(after.tools.flatMap(({ method, path }) => (method === undefined ? path : [])));
  const paths = new Set(before.tools.map(({ path }) => path));
  const pointers = (tools: ToolScore[]): string[] => tools.map(({ pointer }) => pointer);
  return {
    sameRules: before.rubricVersion === after.rubricVersion,
    gain: after.score - before.score,
    ...changes,
    added: pointers(
      after.tools.filter((tool) => !found.has(tool) && !(tool.method === undefined && paths.has(tool.path))),
    ),
    removed: pointers(before.tools.filter((tool) => !kept.has(tool) && !unread.has(tool.path))),
  };
}
