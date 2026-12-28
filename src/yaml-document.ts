import {
  CST,
  Composer,
  Lexer,
  LineCounter,
  Parser,
  Scalar,
  YAMLParseError,
  isAlias,
  isCollection,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  type Alias,
  type CollectionTag,
  type Document,
  type ErrorCode,
  type Node,
  type Pair,
  type Range,
  type YAMLMap,
} from 'yaml';
import { MAX_REPEATED_VALUES, assertBoundedExpansion } from './json-copy';

/** Characters the aliases of a YAML document may repeat: those of real API descriptions repeat a few thousand */
export const MAX_REPEATED_CHARACTERS = 10_000_000;

/** Levels a YAML document may nest: real API descriptions have up to 23 */
export const MAX_YAML_LEVELS = 500;

/**
 * Tokens a YAML document may have beside one for each `CHARACTERS_PER_TOKEN` of its characters. Each takes up to some
 * 1,200 bytes while the document is read, however few characters it is written in. API descriptions have one for 5
 * characters at most, as JSON in one line, and one for 10 to 14 with a line for each value.
 */
export const MAX_YAML_TOKENS = 500_000;
const CHARACTERS_PER_TOKEN = 4;

/** Blank lines a YAML document may have in a row, far more than anyone writes */
const MAX_BLANK_LINES = 1_000;

/** Comments and blanks in a row, counted once for each level that is open around them */
const MAX_COMMENTS = 10_000_000;
/** Real API descriptions have up to 16 in a row: so few are not counted */
const FEW_COMMENTS = 20;

/** A `%TAG` directive with a prefix of more than 256 characters, which is a part of every tag that uses it */
const LONG_TAG_PREFIX = /^%TAG[ \t]+[^ \t]+[ \t]+[^ \t]{257}/;

/** What is counted over all documents of a caller that reads several */
export interface YamlTotals {
  /** The values their merge keys repeat */
  values: number;
  /** Their tokens beside one for each `CHARACTERS_PER_TOKEN` characters */
  tokens: number;
}

/** Refuse a text that would take far more work than its size tells, before it is parsed */
function assertReadableText(text: string): void {
  for (const [blank] of text.matchAll(/\n\s*\n/g)) {
    if (blank.split('\n').length > MAX_BLANK_LINES + 2) {
      throw new Error(`The YAML document has more than ${MAX_BLANK_LINES} blank lines in a row`);
    }
  }
}

/** The syntax tokens of a text, refused where they would take far more work than their number tells */
function* tokensOf(text: string, lineCounter: LineCounter, totals: YamlTotals): Generator<CST.Token> {
  const parser = new Parser(lineCounter.addNewLine);
  let left = Math.floor(text.length / CHARACTERS_PER_TOKEN);
  let inRow = 0;
  let comments = 0;
  const endRow = () => {
    if (inRow > FEW_COMMENTS) comments += inRow * parser.stack.length;
    if (comments > MAX_COMMENTS) throw new Error('The YAML document has too many comment lines behind nested values');
    inRow = 0;
  };
  let failed = false;
  lineCounter.addNewLine(0);
  for (const lexeme of new Lexer().lex(text)) {
    const type = CST.tokenType(lexeme);
    if (type === 'comment' || type === 'newline' || type === 'space') inRow++;
    else {
      endRow();
      // The lexer announces a plain text with a mark of its own, which is no token
      if (type !== 'scalar' && --left < 0 && ++totals.tokens > MAX_YAML_TOKENS) {
        const allowed = `${MAX_YAML_TOKENS} tokens beside one for each ${CHARACTERS_PER_TOKEN} characters`;
        throw new Error(`The YAML document has more than ${allowed}`);
      }
    }
    for (const token of parser.next(lexeme)) {
      if (token.type === 'directive' && LONG_TAG_PREFIX.test(token.source)) {
        throw new Error('The YAML document has a %TAG prefix of more than 256 characters');
      }
      if (token.type === 'error') {
        // The first is the one that is reported
        if (failed) continue;
        failed = true;
      }
      yield token;
    }
    // The document itself is the first of them, and a text or a number no level
    if (parser.stack.length > MAX_YAML_LEVELS + 1 && 'items' in parser.stack[parser.stack.length - 1]) {
      throw new Error(`The YAML document is nested more than ${MAX_YAML_LEVELS} levels deep`);
    }
  }
  endRow();
  yield* parser.end();
}

/** What a `Composer` calls for each mistake and each warning: its own, which its types do not show */
interface Reports {
  onError(source: unknown, code: string, message: string, isWarning?: boolean): void;
}

/** Which plain texts are numbers, dates and so on: what the version of a document says, unless this does */
interface YamlSchema {
  schema?: 'core';
  resolveKnownTags?: true;
}

/** `parseDocument` of `yaml`, over `tokensOf`: of the mistakes it finds only the first is kept, and no warning */
function composeDocument(
  text: string,
  lineCounter: LineCounter,
  schema: YamlSchema,
  totals: YamlTotals,
): Document.Parsed {
  const composer = new Composer({
    ...schema,
    lineCounter,
    prettyErrors: false,
    uniqueKeys: false,
    // YAML 1.2 has none, but other readers of API descriptions know them, whatever version a document says it is
    merge: true,
    customTags: (tags) => [orderedMap, ...tags],
  });
  const reports = composer as unknown as Reports;
  const { onError } = reports;
  let failed = false;
  reports.onError = (source, code, message, isWarning) => {
    if (isWarning || failed) return;
    failed = true;
    onError(source, code, message);
  };
  const documents = composer.compose(tokensOf(text, lineCounter, totals), true, text.length);
  // A text without a document has an empty one
  const document = documents.next().value as Document.Parsed;
  const second = documents.next().value;
  if (second) {
    const [start, end] = second.range;
    const message = 'Source contains multiple documents; please use YAML.parseAllDocuments()';
    document.errors.push(new YAMLParseError([start, end], 'MULTIPLE_DOCS', message));
  }
  return document;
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

type Anchored = Exclude<Node, Alias>;

/** A mistake that `yaml` is not asked to look for, or finds without saying where */
interface Mistake {
  /** Where its text starts */
  at: number;
  code: ErrorCode;
  message: string;
}

/** What a document holds that takes more work than its characters tell, and the first mistake in it */
interface Findings {
  mistake?: Mistake;
  /** The characters the aliases repeat, counted to one more than they may */
  characters: number;
  /** The values the merge keys (`<<: *a`) repeat */
  values: number;
}

/** `yaml` makes a symbol of a merge key. One tagged as a text is a merge key too. */
const isMergeKey = (key: unknown): boolean =>
  isScalar(key) && (typeof key.value === 'symbol' || (key.value === '<<' && key.type === Scalar.PLAIN));

/** Whether a key is no text, number or other plain value, but a list, a map, or a value such as a date */
const isNoPlainKey = (key: unknown): boolean =>
  isCollection(key) || (isScalar(key) && key.value !== null && typeof key.value === 'object');

/** The key such a value is: its text */
function textKey({ range }: Node, text: string): Scalar {
  const [start, end] = range as Range;
  const key = new Scalar(text.slice(start, end).trimEnd());
  // Not plain, where `<<` would be a merge key
  key.type = Scalar.QUOTE_DOUBLE;
  return key;
}

/** Tells `alias` what it means: to find that, `yaml` goes through all anchors and aliases before it, each time */
function nameTarget(alias: Alias, target: Anchored): void {
  const { resolve } = alias;
  // Its own way still converts a target that is not converted yet, such as the map in `<<: &a {}`
  alias.resolve = (document, context) =>
    resolve.call(alias, document, context && { ...context, aliasResolveCache: [target] });
}

/**
 * Reads a document once, in the order of its text, and prepares it for the conversion:
 *
 * - A list, a map or a date as a key becomes its text. OpenAPI has no such key, but a template that is not filled in
 *   yet, `version: {{ version }}`, has one.
 * - An anchor that no alias names is left out.
 * - An alias is told what it means.
 * - The symbol that `yaml` makes of a merge key becomes its text, which is what an alias of it stands for.
 */
function readDocument({ contents }: Document.Parsed, text: string): Findings {
  const found: Findings = { characters: 0, values: 0 };
  /** The last node of each name so far: the one an alias means */
  const anchors = new Map<string, Anchored>();
  const unnamed = new Set<Anchored>();
  const targets = new Map<unknown, unknown>();
  /** The characters of each anchored node and the values of each list and map, once it is read to its end */
  const characters = new Map<unknown, number>();
  const values = new Map<unknown, number>();
  const resolve = (node: unknown): unknown => (isAlias(node) ? targets.get(node) : node);
  const report = (at: number, code: ErrorCode, message: string): void => {
    if (at < (found.mistake?.at ?? Infinity)) found.mistake = { at, code, message };
  };

  /** Returns the values the conversion of `node` makes */
  const read = (node: unknown): number => {
    if (isPair(node)) return readPair(node);
    if (!isNode(node)) return 1;
    if (isScalar(node) && typeof node.value === 'symbol') node.value = node.source;
    if (isAlias(node)) {
      const target = anchors.get(node.source);
      targets.set(node, target);
      if (target !== undefined) {
        unnamed.delete(target);
        nameTarget(node, target);
      }
      // An alias of a map of aliases can repeat more than a number can tell, and would then count as nothing
      found.characters = Math.min(found.characters + (characters.get(target) ?? 0), MAX_REPEATED_CHARACTERS + 1);
      return 1;
    }
    if (node.anchor) {
      anchors.set(node.anchor, node);
      unnamed.add(node);
    }
    const repeated = found.characters;
    let size = 1;
    if (isMap(node)) report(repeatedKeyAt(node), 'DUPLICATE_KEY', 'Map keys must be unique');
    if (isCollection(node)) {
      for (const item of node.items) size += read(item);
      values.set(node, size);
    }
    if (node.anchor) {
      const [start, end] = node.range as Range;
      characters.set(node, end - start + found.characters - repeated);
    }
    return size;
  };

  const readPair = (pair: Pair): number => {
    const merges = isMergeKey(pair.key);
    let size = read(pair.key);
    if (isNoPlainKey(resolve(pair.key))) pair.key = textKey(pair.key as Node, text);
    size += read(pair.value);
    if (!merges || found.values > MAX_REPEATED_VALUES) return size;
    // It stands for all that the maps it names hold, the merge keys in those included
    const source = resolve(pair.value);
    const [at] = (pair.key as Scalar.Parsed).range;
    for (const item of isSeq(source) ? source.items : [pair.value]) {
      const map = resolve(item);
      if (map === undefined) {
        const { source: name } = item as Alias;
        report(at, 'BAD_ALIAS', `Unresolved alias (the anchor must be set before the alias): ${name}`);
      } else if (!isMap(map)) report(at, 'TAG_RESOLVE_FAILED', 'Merge sources must be maps or map aliases');
      // One that is not read to its end is merged into itself
      const again = values.get(map) ?? Infinity;
      size += again;
      found.values += again;
    }
    return size;
  };

  read(contents);
  for (const node of unnamed) node.anchor = undefined;
  return found;
}

/**
 * `yaml.parse`, refusing what makes a small document cost much: aliases or merge keys that repeat much, an alias graph
 * that expands without bound, and what `assertReadableText` and `tokensOf` refuse. A repeated key is found here, in one
 * pass over the document, and only the error that is thrown is given its line and column.
 *
 * What a caller that reads several documents counts over all of them is in `totals`. The tokens have their limit here; of
 * what the merge keys repeat, which is only added, the limit here is for one document.
 */
export function parseYamlText(
  text: string,
  totals: YamlTotals = { values: 0, tokens: 0 },
  schema: YamlSchema = {},
): unknown {
  assertReadableText(text);
  const lineCounter = new LineCounter();
  const document = composeDocument(text, lineCounter, schema, totals);
  const { mistake, characters, values } = readDocument(document, text);
  let [error] = document.errors;
  if (mistake !== undefined && !(error?.pos[0] < mistake.at)) {
    error = new YAMLParseError([mistake.at, mistake.at + 1], mistake.code, mistake.message);
  }
  if (error) {
    const [start, end] = error.pos;
    const { line, col } = lineCounter.linePos(start);
    error.linePos = [{ line, col }, lineCounter.linePos(end)];
    error.message += ` at line ${line}, column ${col}`;
    throw error;
  }
  if (values > MAX_REPEATED_VALUES) {
    throw new Error(`The merge keys of the YAML document repeat more than ${MAX_REPEATED_VALUES} values`);
  }
  totals.values += values;
  if (characters > MAX_REPEATED_CHARACTERS) {
    throw new Error(`The aliases of the YAML document expand to more than ${MAX_REPEATED_CHARACTERS} characters`);
  }
  // The limits above and below take the place of its own count of aliases
  const value = document.toJS({ maxAliasCount: -1 });
  // What the aliases repeat of the texts is counted already, and an equal text that is written out is in the document
  assertBoundedExpansion(value, MAX_REPEATED_VALUES, Infinity);
  return value;
}
