/**
 * The targets of overlay actions: which JSONPath they are, and which places of a document they name.
 *
 * @module
 */
import { OverlayError, printable } from './errors';

/** A list or map of the document */
type Container = Record<string, unknown> | unknown[];

/** A place a target names: the value there, and the list or map that holds it (`null`: the document itself) */
export interface Match {
  parent: Container | null;
  key: string | number | null;
  value: unknown;
}

type Segment =
  | { kind: 'child'; name: string; recursive: boolean }
  | { kind: 'wildcard'; recursive: boolean }
  | { kind: 'index'; index: number; recursive: boolean }
  | Filter;

type Filter = { kind: 'filter'; field: string; op: 'exists' | '==' | '!='; literal?: unknown; recursive: boolean };

/** Longest stretch of a target an error quotes: a target holds a path key and often a filter */
const SHOWN_TARGET_LENGTH = 256;

/** A target, or a part of one, for an error: cut, and without characters a terminal or a log obeys */
export function shownTarget(text: string): string {
  return printable(text.length > SHOWN_TARGET_LENGTH ? `${text.slice(0, SHOWN_TARGET_LENGTH)}...` : text);
}

export function isContainer(value: unknown): value is Container {
  return value !== null && typeof value === 'object';
}

/** The own `field` of an object, `undefined` for one without it and for what is no object */
function fieldOf(value: unknown, field: string): unknown {
  return isContainer(value) && !Array.isArray(value) && Object.hasOwn(value, field) ? value[field] : undefined;
}

/**
 * Parse the supported JSONPath subset:
 *
 * - `$` root
 * - `.name` / `['name']` / `["name"]` — named child (quotes allow any chars)
 * - `.*` / `[*]` — wildcard over object values / array elements
 * - `[3]` — array index
 * - `[?(@.field)]` / `[?(@.field == 'v')]` / `[?(@.field != 42)]` — filters
 *   (literals: quoted strings, numbers, true/false)
 * - `..` before any of the above — recursive descent
 */
export function parseTarget(path: string): Segment[] {
  const refused = (problem: string): OverlayError => new OverlayError(problem, { target: shownTarget(path) });
  const inPath = `in '${shownTarget(path)}'`;
  if (!path.startsWith('$')) {
    throw refused(`Overlay target must be a JSONPath starting with '$'; received '${shownTarget(path)}'`);
  }

  const segments: Segment[] = [];
  let rest = path.slice(1);

  while (rest.length > 0) {
    let recursive = false;
    if (rest.startsWith('..')) {
      recursive = true;
      rest = rest.slice(2);
      // `..name` — recursive named child without brackets
      const bare = rest.match(/^([A-Za-z_][\w-]*)/);
      if (bare) {
        segments.push({ kind: 'child', name: bare[1], recursive });
        rest = rest.slice(bare[0].length);
        continue;
      }
    } else if (rest.startsWith('.')) {
      rest = rest.slice(1);
      if (rest.startsWith('*')) {
        segments.push({ kind: 'wildcard', recursive });
        rest = rest.slice(1);
        continue;
      }
      const bare = rest.match(/^([A-Za-z_][\w-]*)/);
      if (bare) {
        segments.push({ kind: 'child', name: bare[1], recursive });
        rest = rest.slice(bare[0].length);
        continue;
      }
      throw refused(`Invalid JSONPath segment after '.' ${inPath}`);
    }

    if (!rest.startsWith('[')) throw refused(`Invalid JSONPath segment at '${shownTarget(rest)}' ${inPath}`);

    const end = bracketEnd(rest);
    if (end === undefined) throw refused(`Unterminated '[' selector ${inPath}`);
    const inner = rest.slice(1, end).trim();
    rest = rest.slice(end + 1);

    if (inner === '*') {
      segments.push({ kind: 'wildcard', recursive });
    } else if (/^-?\d+$/.test(inner)) {
      segments.push({ kind: 'index', index: parseInt(inner, 10), recursive });
    } else if (/^'.*'$/.test(inner) || /^".*"$/.test(inner)) {
      segments.push({ kind: 'child', name: inner.slice(1, -1), recursive });
    } else if (inner.startsWith('?(') && inner.endsWith(')')) {
      const filter = parseFilter(inner.slice(2, -1).trim());
      if (typeof filter === 'string') throw refused(`${filter} ${inPath}`);
      segments.push({ ...filter, recursive });
    } else {
      throw refused(`Unsupported JSONPath selector '[${shownTarget(inner)}]' ${inPath}`);
    }
  }

  return segments;
}

/**
 * Where the selector that `input` opens with ends, respecting quotes (`['a[0]']`) AND nested
 * unquoted brackets (`[?(@['name'] == 'x')]`)
 */
function bracketEnd(input: string): number | undefined {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 1; i < input.length; i++) {
    const char = input[i];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '[') {
      depth++;
    } else if (char === ']') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return undefined;
}

/** The filter `expression` is, or what is wrong with it. Read from left to right: no part of it is tried twice */
function parseFilter(expression: string): Omit<Filter, 'recursive'> | string {
  const unsupported = `Unsupported filter expression '?(${shownTarget(expression)})'`;
  const named = expression.match(/^@(?:\.([A-Za-z_][\w-]*)|\['([^']*)'\]|\["([^"]*)"\])/);
  if (!named) return unsupported;
  const field = named[1] ?? named[2] ?? named[3];
  const comparison = expression.slice(named[0].length).trimStart();
  if (comparison === '') return { kind: 'filter', field, op: 'exists' };

  const op = comparison.slice(0, 2);
  const raw = comparison.slice(2).trim();
  if ((op !== '==' && op !== '!=') || raw === '') return unsupported;
  let literal: unknown;
  if (/^'.*'$/.test(raw) || /^".*"$/.test(raw)) {
    literal = raw.slice(1, -1);
  } else if (/^-?\d+(\.\d+)?$/.test(raw)) {
    literal = parseFloat(raw);
  } else if (raw === 'true' || raw === 'false') {
    literal = raw === 'true';
  } else {
    return `Unsupported filter literal '${shownTarget(raw)}'`;
  }
  return { kind: 'filter', field, op, literal };
}

/** What reading a list or map takes, in values looked at in one: it is remembered, and gives a list of its own */
const LOOKS_FOR_CONTAINER = 5;

/** The objects that a filter chooses from: those the steps before it lead to, with the field it compares */
interface Members {
  /** The steps and the field */
  of: string;
  field: string;
  /** Whether no member is in another one */
  isFlat: boolean;
  matches: Match[];
}

/**
 * Finds the targets of the actions of one overlay in one document, which is a tree: no list or map is in two places.
 *
 * An overlay often has one action for each operation, found by its `operationId`. So what the last filter with `==`
 * chose from is remembered until a change of the document can make a difference to it: `updating`, `removed` and
 * `forget` are to be called for each change. The field of a member is read when it is compared.
 */
export class TargetSearch {
  private looks = 0;
  private members: Members | undefined;

  /** `maxLooks`: the values of `document` that all targets together may look at */
  constructor(
    private readonly document: object,
    private readonly maxLooks: number,
  ) {}

  /** The places `segments` name, each once */
  find(segments: Segment[]): Match[] {
    const root: Match[] = [{ parent: null, key: null, value: this.document }];
    // Behind an index or another filter, a change of the document can lead to another place
    const first = segments.findIndex(({ kind }) => kind === 'filter' || kind === 'index');
    const filter = segments[first];
    if (filter?.kind !== 'filter' || filter.op !== '==') return this.follow(root, segments);
    const before = segments.slice(0, first);
    const of = JSON.stringify([before, filter.field, filter.recursive]);
    if (this.members?.of !== of) {
      const { field } = filter;
      const matches = this.follow(root, [...before, { ...filter, op: 'exists' }]);
      const isFlat = !filter.recursive && before.every(({ recursive }) => !recursive);
      this.members = { of, field, isFlat, matches };
    }
    const { matches } = this.members;
    this.look(matches.length);
    const chosen = matches.filter(({ value }) => fieldOf(value, filter.field) === filter.literal);
    return this.follow(chosen, segments.slice(first + 1));
  }

  /** `update`, `text` as JSON, is about to be merged into, or put in the place of, what `targets` name */
  updating(targets: Match[], update: unknown, text: string): void {
    if (!this.members) return;
    // What has the field already stays the member it is, or none. Any other object that gets it can be a new one
    const { field } = this.members;
    const name = JSON.stringify(field);
    if (!text.includes(name)) return;
    const value = fieldOf(update, field);
    if (value !== undefined && !isContainer(value) && targets.every((to) => fieldOf(to.value, field) !== undefined)) {
      const { [field]: _, ...others } = update as Record<string, unknown>;
      if (!JSON.stringify(others).includes(name)) return;
    }
    this.forget();
  }

  /** What `targets` name was taken out of the lists and maps that hold it */
  removed(targets: Match[]): void {
    if (!this.members) return;
    const { matches, isFlat } = this.members;
    const gone = new Set(targets);
    const left = matches.filter((match) => !gone.has(match));
    const areMembers = left.length + gone.size === matches.length;
    // In a list, those behind have another place now
    if (isFlat && areMembers && !targets.some(({ parent }) => Array.isArray(parent))) this.members.matches = left;
    else this.forget();
  }

  /** A list or map was replaced */
  forget(): void {
    this.members = undefined;
  }

  /** Count `values` that are looked at */
  look(values: number): void {
    this.looks += values;
    if (this.looks <= this.maxLooks) return;
    throw new OverlayError(
      `The actions of the overlay look at more than ${this.maxLooks} values of the document together. Name the place ` +
        `of a target ($.paths['/pets'].get) instead of searching for it with '..' or '*'`,
      { maxOverlayLooks: this.maxLooks },
    );
  }

  private follow(matches: Match[], segments: Segment[]): Match[] {
    return segments.reduce((found, segment) => this.step(found, segment), matches);
  }

  /** The places one step leads to from `matches` */
  private step(matches: Match[], segment: Segment): Match[] {
    const from = matches.map(({ value }) => value).filter(isContainer);
    const next: Match[] = [];
    for (const node of segment.recursive ? this.withDescendants(from) : from) {
      this.look(LOOKS_FOR_CONTAINER);
      if (segment.kind === 'child') {
        // Keys that reach Object.prototype are never matched. Literal comparisons (not a shared Set) so static
        // analysis recognizes the prototype-pollution sanitizer (CodeQL js/prototype-polluting-assignment)
        const { name } = segment;
        if (Array.isArray(node) || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
        if (Object.hasOwn(node, name)) next.push({ parent: node, key: name, value: node[name] });
      } else if (segment.kind === 'index') {
        if (!Array.isArray(node)) continue;
        const index = segment.index < 0 ? node.length + segment.index : segment.index;
        if (index >= 0 && index < node.length) next.push({ parent: node, key: index, value: node[index] });
      } else {
        this.eachMember(node, (key, value) => {
          if (segment.kind === 'wildcard' || isKept(segment, value)) next.push({ parent: node, key, value });
        });
      }
    }
    return next;
  }

  private eachMember(node: Container, visit: (key: string | number, value: unknown) => void): void {
    if (Array.isArray(node)) {
      this.look(node.length);
      node.forEach((value, index) => visit(index, value));
      return;
    }
    const keys = Object.keys(node);
    this.look(keys.length);
    for (const key of keys) visit(key, node[key]);
  }

  /** `nodes` and all lists and maps in them, each once and before what it holds. With its own stack, for any depth */
  private withDescendants(nodes: Container[]): Container[] {
    const found: Container[] = [];
    // In a tree, only what several start from can be met again
    const met = nodes.length > 1 ? new Set<Container>() : undefined;
    const stack = [...nodes].reverse();
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      if (met?.has(node)) continue;
      met?.add(node);
      found.push(node);
      const values: unknown[] = Array.isArray(node) ? node : Object.values(node);
      this.look(LOOKS_FOR_CONTAINER + values.length);
      for (let index = values.length - 1; index >= 0; index--) {
        const value = values[index];
        if (isContainer(value)) stack.push(value);
      }
    }
    return found;
  }
}

/** Whether a filter selects a member of the list or map it is applied to: an object, by a field of its own */
function isKept({ field, op, literal }: Filter, member: unknown): boolean {
  if (!isContainer(member) || Array.isArray(member)) return false;
  const value = fieldOf(member, field);
  if (op === 'exists') return value !== undefined;
  return op === '==' ? value === literal : value !== literal;
}
