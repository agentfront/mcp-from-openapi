import {
  LineCounter,
  YAMLParseError,
  isAlias,
  isCollection,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type CollectionTag,
  type Document,
  type Scalar,
  type YAMLMap,
} from 'yaml';
import { MAX_REPEATED_VALUES, assertBoundedExpansion } from './json-copy';

/** Aliases a YAML document may use: resolving each one scans the document, so many cost quadratic time */
export const MAX_YAML_ALIASES = 2_000;

/** A `%TAG` directive with a prefix of more than 256 characters, which is a part of every tag that uses it */
const LONG_TAG_PREFIX = /%TAG[ \t]+[^ \t\n]+[ \t]+[^ \t\n]{257}/;

/** Blank lines a YAML document may have in a row, far more than anyone writes */
const MAX_BLANK_LINES = 1_000;

/** Refuse a text that would take far more work than its size tells, before it is parsed */
function assertReadableText(text: string): void {
  if (LONG_TAG_PREFIX.test(text)) throw new Error('The YAML document has a %TAG prefix of more than 256 characters');
  for (const [blank] of text.matchAll(/\n\s*\n/g)) {
    if (blank.split('\n').length > MAX_BLANK_LINES + 2) {
      throw new Error(`The YAML document has more than ${MAX_BLANK_LINES} blank lines in a row`);
    }
  }
}

/** An `!!omap` stays the list of its pairs, as other readers have it */
const orderedMap: CollectionTag = {
  tag: 'tag:yaml.org,2002:omap',
  collection: 'seq',
  default: false,
  resolve: (pairs) => pairs,
};

/** Where the first key of `map` stands that is there before, as `yaml` compares them: two scalars with one value */
function repeatedKeyAt(map: YAMLMap): number {
  const values = new Set<unknown>();
  for (const { key } of map.items) {
    if (!isScalar(key)) continue;
    if (values.has(key.value)) return (key as Scalar.Parsed).range[0];
    // One `NaN` is not another
    if (!Number.isNaN(key.value)) values.add(key.value);
  }
  return Infinity;
}

/**
 * Refuse merge keys (`<<: *a`, which `%YAML 1.1` gives a document) that repeat too much: each one stands for all that
 * the maps it names hold, the merge keys in those included.
 */
function assertBoundedMerges({ schema, contents }: Document.Parsed): void {
  if (!schema.tags.some(({ tag }) => tag === 'tag:yaml.org,2002:merge')) return;
  const anchors = new Map<string, unknown>();
  const targets = new Map<unknown, unknown>();
  const sizes = new Map<unknown, number>();
  const resolve = (node: unknown): unknown => (isAlias(node) ? targets.get(node) : node);
  let named = 0;
  let repeated = 0;
  // The values the conversion of a node makes
  const sizeOf = (node: unknown): number => {
    if (isPair(node)) {
      let size = sizeOf(node.key) + sizeOf(node.value);
      // `yaml` makes a symbol of a merge key, the only one a parsed document has
      if (!isScalar(node.key) || (node.key.value !== '<<' && typeof node.key.value !== 'symbol')) return size;
      const source = resolve(node.value);
      for (const map of isSeq(source) ? source.items.map(resolve) : [source]) {
        const again = sizes.get(map) ?? (isCollection(map) ? Infinity : 0);
        size += again;
        repeated += again;
      }
      if (repeated > MAX_REPEATED_VALUES) {
        throw new Error(`The merge keys of the YAML document repeat more than ${MAX_REPEATED_VALUES} values`);
      }
      return size;
    }
    if (isAlias(node)) {
      targets.set(node, anchors.get(node.source));
      // Finding what it names is work too
      return 1 + ++named / 100;
    }
    if (isNode(node) && node.anchor) {
      anchors.set(node.anchor, node);
      named++;
    }
    if (!isCollection(node)) return 1;
    let size = 1;
    for (const item of node.items) size += sizeOf(item);
    sizes.set(node, size);
    return size;
  };
  sizeOf(contents);
}

/**
 * `yaml.parse`, refusing what makes a small document cost much: many aliases or merge keys, an alias graph that expands
 * without bound, and `assertReadableText`. A repeated key is found here, in one pass over the document, and only the
 * error that is thrown is given its line and column.
 */
export function parseYamlText(text: string): unknown {
  assertReadableText(text);
  const lineCounter = new LineCounter();
  const document = parseDocument(text, {
    lineCounter,
    prettyErrors: false,
    uniqueKeys: false,
    customTags: (tags) => [orderedMap, ...tags],
  });
  let aliases = 0;
  let repeatedAt = Infinity;
  visit(document, {
    Map(_, map) {
      repeatedAt = Math.min(repeatedAt, repeatedKeyAt(map));
    },
    Alias() {
      aliases++;
      return aliases > MAX_YAML_ALIASES ? visit.BREAK : undefined;
    },
  });
  let [error] = document.errors;
  if (repeatedAt < Infinity && !(error?.pos[0] < repeatedAt)) {
    error = new YAMLParseError([repeatedAt, repeatedAt + 1], 'DUPLICATE_KEY', 'Map keys must be unique');
  }
  if (error) {
    const [start, end] = error.pos;
    const { line, col } = lineCounter.linePos(start);
    error.linePos = [{ line, col }, lineCounter.linePos(end)];
    error.message += ` at line ${line}, column ${col}`;
    throw error;
  }
  if (aliases > MAX_YAML_ALIASES) throw new Error(`The YAML document uses more than ${MAX_YAML_ALIASES} aliases`);
  assertBoundedMerges(document);
  // The limits above and below take the place of its own count of aliases
  const value = document.toJS({ maxAliasCount: -1 });
  assertBoundedExpansion(value);
  return value;
}
