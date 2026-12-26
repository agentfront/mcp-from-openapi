import { MAX_REPEATED_VALUES } from './json-copy';

/** Values `$RefParser` may copy for the references of a document: real API descriptions copy a few thousand */
export const MAX_COPIED_VALUES = 1_000_000;

/** Values it may copy for the keys beside one `$ref`: it cannot be stopped in the middle of that */
export const MAX_MERGED_VALUES = 2_000_000;

/** How long it may merge what pointers only lead through, which no count sees: real ones do that twice at most */
export const MAX_MERGE_TIME_MS = 1_000;

/** Steps it may take, of about 0.3 µs, beside `STEPS_PER_VALUE` for each value of the documents */
export const MAX_REFERENCE_STEPS = 1_000_000;
/** Real API descriptions need up to 3 */
const STEPS_PER_VALUE = 8;

/** Steps to follow a reference, and to put its value in place */
const FOLLOW = 20;
const PLACE = 10;
/** Characters it handles in a step: of an address it resolves, and of a path it only writes */
const ADDRESS_CHARACTERS = 50;
const PATH_CHARACTERS = 1_000;
/** The same for a pointer, for every two of its parts */
const POINTER_CHARACTERS = 500;
/** Copies that count as one step, each made of the one before */
const COPIES = 5;

/** Characters of an address, with those of the keys above it: real ones have a few hundred */
const MAX_ADDRESS = 14_000;

/** Levels of a document it walks */
const MAX_DEPTH = 500;

/** Spaces in a row: no real `$ref`, `$id` or key holds so many */
const SPACES = /\s{100}/;

/** Why `ReferenceLimits` stopped `$RefParser`, carried out as the `cause` of its error */
export class ReferenceLimitError extends Error {
  constructor(reason: string) {
    super(
      `Its references are too complex: ${reason}. ` +
        'There is no such limit when the whole API is in one document, without a $ref to another one.',
    );
    this.name = 'ReferenceLimitError';
  }
}

/** What `$RefParser` has read, of which only the method that follows a pointer matters here */
interface Refs {
  _resolve(path: string, from: string, options: unknown, visited?: unknown, merges?: boolean): { value: unknown };
}

/** What is watched of a `$RefParser` */
interface Parser {
  resolve(...args: unknown[]): Promise<Refs>;
}

/** One of the parsers of `$RefParser`, which reads the text of a document */
interface DocumentParser {
  parse(file: unknown): unknown;
}

type Container = Record<string, unknown>;

const isContainer = (value: unknown): value is Container =>
  value !== null && typeof value === 'object' && !ArrayBuffer.isView(value);

/** The characters of `value` in an address, where others than ASCII are escapes */
const lengthOf = (value: unknown): number => {
  if (typeof value !== 'string') return 0;
  try {
    return encodeURI(value).length;
  } catch {
    // Half of a surrogate pair
    return value.length * 9;
  }
};

/** The path that leads to a value of a document, as `$RefParser` writes it */
interface Place {
  /** Its characters, with those of every `$id` on the way: they are part of the addresses below it */
  length: number;
  /** The characters of those `$id`s alone */
  ids: number;
  /** Whether a key on the way holds `SPACES` */
  spaces: boolean;
  /** Whether it is in a JSON Schema of draft-04, where `id` is what `$id` is elsewhere */
  draft4: boolean;
}

/** What a container holds, a value as often as a path leads to it, and the steps it took */
interface Content {
  values: number;
  objects: number;
  steps: number;
  /** The characters the longest address in it has beyond the path that leads to the container */
  reach: number;
}

/**
 * Bounds what `$RefParser` does for the references of a document.
 *
 * Replacing references can take more work and memory than the size of the
 * documents tells. So each document is measured before `$RefParser` walks it
 * (`read`, `parsers`), and what it follows, writes and copies is counted while
 * it does (`watch`, `walked`, `placed`). What passes a limit throws a
 * `ReferenceLimitError`.
 *
 * `$RefParser` has no hook that sees the pointers it follows: `watch` wraps a
 * method of its own, so its version is pinned.
 */
export class ReferenceLimits {
  private values = 0;
  private steps = 0;
  private copied = 0;
  private mergeTime = 0;
  /** When it began to merge what a pointer leads through */
  private merging: number | undefined;
  /** The most keys of one object, and the most objects in what one `$ref` has beside it */
  private widest = 0;
  private beside = 0;
  /** The longest path of what has an address to resolve, and the most characters of `$id`s in one */
  private longest = 0;
  private ids = 0;
  /** Every container of the documents, and every copy that was counted; without its content while it is walked */
  private readonly known = new WeakMap<object, Content | undefined>();
  /** The characters of the address it follows a reference from */
  private around = 0;
  /** The object the last reference led to, which is copied when that has keys beside it */
  private target: object = {};
  /** How many copies led to each, one made of the other, and the most of all */
  private readonly chains = new WeakMap<object, number>();
  private longestChain = 0;
  /** Values of the documents that a YAML alias repeats */
  private repeated = 0;
  private stopped: ReferenceLimitError | undefined;

  /** Measures a document before `$RefParser` walks it */
  read(document: unknown): void {
    if (isContainer(document)) this.measure(document, { length: 0, ids: 0, spaces: false, draft4: false }, 0);
  }

  private measure(node: Container, above: Place, depth: number): Content {
    if (depth > MAX_DEPTH) this.stop(`a document is more than ${MAX_DEPTH} levels deep`);
    const { steps } = this;
    this.known.set(node, undefined);
    const place = this.arrive(node, above);
    const keys = Object.keys(node);
    const isList = Array.isArray(node);
    const reach = place.length - above.length + lengthOf(node['$ref']);
    const content: Content = { values: keys.length, objects: isList ? 0 : 1, steps: 0, reach };
    this.values += keys.length;
    if (!isList) this.widest = Math.max(this.widest, keys.length);
    for (const key of keys) {
      const child = node[key];
      if (!isContainer(child)) continue;
      const below = { ...place, length: place.length + lengthOf(key) + 1, spaces: place.spaces || SPACES.test(key) };
      const held = this.known.has(child) ? this.repeat(child, below) : this.measure(child, below, depth + 1);
      content.values += held.values;
      content.objects += held.objects;
      if (held.reach > 0) content.reach = Math.max(content.reach, below.length + held.reach - above.length);
    }
    if (typeof node['$ref'] === 'string') this.beside = Math.max(this.beside, content.objects - 1);
    content.steps = this.steps - steps;
    this.known.set(node, content);
    return content;
  }

  /** Counts a YAML alias at each place it leads to */
  private repeat(node: Container, place: Place): Content {
    const content = this.known.get(node);
    // It holds itself: beside a `$ref` it would be copied without end
    if (content === undefined) return { values: 0, objects: Infinity, steps: 0, reach: 0 };
    if (content.reach > 0) this.checkAddress(place.length + content.reach);
    this.repeated += content.values;
    if (this.repeated > MAX_REPEATED_VALUES) {
      this.stop(`YAML aliases expand to more than ${MAX_REPEATED_VALUES} values`);
    }
    this.spend(content.steps + (content.values * place.length) / ADDRESS_CHARACTERS);
    return content;
  }

  /** Counts the path that leads to `node`, and the addresses `$RefParser` resolves there */
  private arrive(node: Container, above: Place): Place {
    const { $ref: reference, $id: id, $schema: schema } = node;
    const draft4 = above.draft4 || (typeof schema === 'string' && schema.includes('draft-04/'));
    const addresses = [reference, id, draft4 ? node['id'] : undefined].filter((text) => typeof text === 'string');
    if (addresses.length === 0) {
      this.spend(above.length / PATH_CHARACTERS);
      return draft4 === above.draft4 ? above : { ...above, draft4 };
    }
    if (above.spaces || addresses.some((text) => SPACES.test(text))) {
      this.stop('a $ref or $id, or a key above it, holds 100 spaces in a row');
    }
    const own = lengthOf(id) + (draft4 ? lengthOf(node['id']) : 0);
    const place = { ...above, draft4, length: above.length + own, ids: above.ids + own };
    const address = place.length + lengthOf(reference);
    this.checkAddress(address);
    this.longest = Math.max(this.longest, place.length);
    this.ids = Math.max(this.ids, place.ids);
    this.spend(address / ADDRESS_CHARACTERS);
    return place;
  }

  private checkAddress(characters: number): void {
    if (characters > MAX_ADDRESS) this.stop(`a $ref or $id has an address of more than ${MAX_ADDRESS} characters`);
  }

  /** The parsers of `$RefParser`, each measuring the document it reads before it is walked */
  parsers<T extends object>(parsers: T): T {
    const measured = Object.entries(parsers as Record<string, DocumentParser>).map(([name, parser]) => [
      name,
      {
        ...parser,
        parse: async (file: unknown): Promise<unknown> => {
          // After an error the next parser is tried: none may read what was refused
          if (this.stopped !== undefined) throw this.stopped;
          const document = await parser.parse(file);
          this.read(document);
          return document;
        },
      },
    ]);
    return Object.fromEntries(measured) as T;
  }

  /** Makes `parser` count each reference it follows, once it has read every document */
  watch<T>(parser: T): T {
    const watched = parser as unknown as Parser;
    const { resolve } = watched;
    watched.resolve = async (...args) => {
      const refs = await resolve.apply(watched, args);
      this.checkMerges();
      const follow = refs._resolve;
      refs._resolve = (path, from, options, visited, merges) => {
        const hash = path.indexOf('#');
        const fragment = hash < 0 ? '' : path.slice(hash);
        const parts = fragment.split(/\/|%2f/i).length;
        const { around } = this;
        this.spend(
          FOLLOW +
            (path.length + from.length + around + parts * this.ids) / ADDRESS_CHARACTERS +
            (parts * this.longestChain) / COPIES +
            (parts ** 2 * fragment.length) / POINTER_CHARACTERS,
        );
        this.around = from.length;
        const pointer = follow.call(refs, path, from, options, visited, merges);
        this.around = around;
        const { value } = pointer;
        this.spend(isContainer(value) ? Object.keys(value).length : 0);
        if (isContainer(value)) {
          this.countNew(value);
          this.target = value;
        }
        if (visited !== undefined && merges === true) this.merging = Date.now();
        return pointer;
      };
      return refs;
    };
    return parser;
  }

  /** Counts the path of a value it walks, which it writes with every reference on the way; it leaves none out */
  walked(path: string, value: unknown): false {
    this.spend(path.length / PATH_CHARACTERS);
    if (isContainer(value)) this.countNew(value);
    return false;
  }

  /** Counts a value that took the place of a reference */
  placed(value: unknown): void {
    this.spend(PLACE);
    if (isContainer(value)) this.countNew(value);
  }

  /** Counts what `value` holds that no document has: it was copied from what the last reference led to */
  private countNew(value: Container): void {
    if (this.known.has(value)) return;
    const chain = 1 + (this.chains.get(this.target) ?? 0);
    this.longestChain = Math.max(this.longestChain, chain);
    const stack = [value];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      if (this.known.has(node)) continue;
      this.known.set(node, undefined);
      this.chains.set(node, chain);
      const children = Object.values(node);
      this.copied += 1 + children.length;
      if (this.copied > MAX_COPIED_VALUES) this.stop(`they copy more than ${MAX_COPIED_VALUES} values`);
      // The references and the keys in it count once more
      this.spend((1 + children.length) * (this.longest / ADDRESS_CHARACTERS + chain / COPIES));
      if (!Array.isArray(node) && children.length > this.widest) {
        this.widest = children.length;
        this.checkMerges();
      }
      for (const child of children) if (isContainer(child)) stack.push(child);
    }
  }

  /** Each object beside a `$ref` can have the widest object of all copied into it */
  private checkMerges(): void {
    if (this.beside * this.widest > MAX_MERGED_VALUES) {
      this.stop(`the keys beside a $ref can copy more than ${MAX_MERGED_VALUES} values at once`);
    }
  }

  private spend(steps: number): void {
    this.steps += steps;
    const allowed = MAX_REFERENCE_STEPS + this.values * STEPS_PER_VALUE;
    if (this.steps > allowed) this.stop(`following them takes more than ${allowed} steps`);
    if (this.merging === undefined) return;
    this.mergeTime += Date.now() - this.merging;
    this.merging = undefined;
    if (this.mergeTime > MAX_MERGE_TIME_MS) {
      this.stop(`merging the keys beside a $ref that others lead through takes longer than ${MAX_MERGE_TIME_MS} ms`);
    }
  }

  private stop(reason: string): never {
    this.stopped = new ReferenceLimitError(reason);
    throw this.stopped;
  }
}
