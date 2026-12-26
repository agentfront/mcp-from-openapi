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
  type Node,
  type Pair,
  type Range,
  type YAMLMap,
} from 'yaml';
import { MAX_REPEATED_VALUES, assertBoundedExpansion } from './json-copy';

/** Aliases a YAML document may use: resolving one reads all others, so many cost quadratic time */
export const MAX_YAML_ALIASES = 2_000;

/** Characters the aliases of a YAML document may repeat: those of real API descriptions repeat a few thousand */
export const MAX_REPEATED_CHARACTERS = 10_000_000;

/** Levels a YAML document may nest: real API descriptions have up to 23 */
export const MAX_YAML_LEVELS = 500;

/** Blank lines a YAML document may have in a row, far more than anyone writes */
const MAX_BLANK_LINES = 1_000;

/** Comments and blanks in a row, counted once for each level that is open around them */
const MAX_COMMENTS = 10_000_000;
/** Real API descriptions have up to 16 in a row: so few are not counted */
const FEW_COMMENTS = 20;

/** A `%TAG` directive with a prefix of more than 256 characters, which is a part of every tag that uses it */
const LONG_TAG_PREFIX = /^%TAG[ \t]+[^ \t]+[ \t]+[^ \t]{257}/;

/** Refuse a text that would take far more work than its size tells, before it is parsed */
function assertReadableText(text: string): void {
  for (const [blank] of text.matchAll(/\n\s*\n/g)) {
    if (blank.split('\n').length > MAX_BLANK_LINES + 2) {
      throw new Error(`The YAML document has more than ${MAX_BLANK_LINES} blank lines in a row`);
    }
  }
}

/** The syntax tokens of a text, refused where they would take far more work than their number tells */
function* tokensOf(text: string, lineCounter: LineCounter): Generator<CST.Token> {
  const parser = new Parser(lineCounter.addNewLine);
  let inRow = 0;
  let comments = 0;
  const endRow = () => {
    if (inRow > FEW_COMMENTS) comments += inRow * parser.stack.length;
    if (comments > MAX_COMMENTS) throw new Error('The YAML document has too many comment lines behind nested values');
    inRow = 0;
  };
  lineCounter.addNewLine(0);
  for (const lexeme of new Lexer().lex(text)) {
    const type = CST.tokenType(lexeme);
    if (type === 'comment' || type === 'newline' || type === 'space') inRow++;
    else endRow();
    for (const token of parser.next(lexeme)) {
      if (token.type === 'directive' && LONG_TAG_PREFIX.test(token.source)) {
        throw new Error('The YAML document has a %TAG prefix of more than 256 characters');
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

/** `parseDocument` of `yaml`, over `tokensOf` */
function composeDocument(text: string, lineCounter: LineCounter): Document.Parsed {
  const composer = new Composer({
    lineCounter,
    prettyErrors: false,
    uniqueKeys: false,
    customTags: (tags) => [orderedMap, ...tags],
  });
  const documents = composer.compose(tokensOf(text, lineCounter), true, text.length);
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

/** What a document holds that takes more work than its characters tell */
interface Findings {
  /** Where the first key stands that its map has before */
  repeatedAt: number;
  aliases: number;
  /** The characters the aliases repeat */
  characters: number;
  /** The values the merge keys (`<<: *a`, which `%YAML 1.1` gives a document) repeat */
  values: number;
}

/** `yaml` makes a symbol of a merge key, the only one a parsed document has */
const isMergeKey = (key: unknown): boolean => isScalar(key) && (key.value === '<<' || typeof key.value === 'symbol');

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

/**
 * Reads a document once, in the order of its text, and prepares it for the conversion:
 *
 * - A list, a map or a date as a key becomes its text. OpenAPI has no such key, but a template that is not filled in
 *   yet, `version: {{ version }}`, has one.
 * - An anchor that no alias names is left out.
 */
function readDocument({ schema, contents }: Document.Parsed, text: string): Findings {
  const found: Findings = { repeatedAt: Infinity, aliases: 0, characters: 0, values: 0 };
  const merges = schema.tags.some(({ tag }) => tag === 'tag:yaml.org,2002:merge');
  /** The last node of each name so far: the one an alias means */
  const anchors = new Map<string, Anchored>();
  const unnamed = new Set<Anchored>();
  const targets = new Map<unknown, unknown>();
  /** The characters of each anchored node and the values of each list and map, once it is read to its end */
  const characters = new Map<unknown, number>();
  const values = new Map<unknown, number>();
  const resolve = (node: unknown): unknown => (isAlias(node) ? targets.get(node) : node);

  /** Returns the values the conversion of `node` makes */
  const read = (node: unknown): number => {
    if (isPair(node)) return readPair(node);
    if (!isNode(node)) return 1;
    if (isAlias(node)) {
      const target = anchors.get(node.source);
      if (target !== undefined) unnamed.delete(target);
      targets.set(node, target);
      found.characters += characters.get(target) ?? 0;
      // Finding what it means is work too
      return 1 + ++found.aliases / 50;
    }
    if (node.anchor) {
      anchors.set(node.anchor, node);
      unnamed.add(node);
    }
    const repeated = found.characters;
    let size = 1;
    if (isMap(node)) found.repeatedAt = Math.min(found.repeatedAt, repeatedKeyAt(node));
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
    let size = read(pair.key);
    if (isNoPlainKey(resolve(pair.key))) pair.key = textKey(pair.key as Node, text);
    size += read(pair.value);
    if (!merges || !isMergeKey(pair.key) || found.values > MAX_REPEATED_VALUES) return size;
    // It stands for all that the maps it names hold, the merge keys in those included
    const source = resolve(pair.value);
    for (const map of isSeq(source) ? source.items.map(resolve) : [source]) {
      const again = values.get(map) ?? (isCollection(map) ? Infinity : 0);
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
 * `yaml.parse`, refusing what makes a small document cost much: many aliases, aliases or merge keys that repeat much,
 * an alias graph that expands without bound, and what `assertReadableText` and `tokensOf` refuse. A repeated key is
 * found here, in one pass over the document, and only the error that is thrown is given its line and column.
 */
export function parseYamlText(text: string): unknown {
  assertReadableText(text);
  const lineCounter = new LineCounter();
  const document = composeDocument(text, lineCounter);
  const { repeatedAt, aliases, characters, values } = readDocument(document, text);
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
  if (values > MAX_REPEATED_VALUES) {
    throw new Error(`The merge keys of the YAML document repeat more than ${MAX_REPEATED_VALUES} values`);
  }
  if (characters > MAX_REPEATED_CHARACTERS) {
    throw new Error(`The aliases of the YAML document expand to more than ${MAX_REPEATED_CHARACTERS} characters`);
  }
  // The limits above and below take the place of its own count of aliases
  const value = document.toJS({ maxAliasCount: -1 });
  assertBoundedExpansion(value);
  return value;
}
