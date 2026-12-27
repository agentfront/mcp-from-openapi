import { MAX_HOST_NAME, namesLongHost } from './base-uri';
import { MAX_REPEATED_VALUES } from './json-copy';
import { RepeatedEntries, TOO_MANY_ENTRIES } from './repeated-entries';
import { SeenByKeys, keysBelow, type Keys } from './reference-places';
import { referenceIn } from './reference-sites';
import { hasMergeKey, mayHaveMergeKey, parseYamlText } from './yaml-document';

/** Values `$RefParser` may copy for the references of a document: real API descriptions copy a few thousand */
export const MAX_COPIED_VALUES = 1_000_000;

/**
 * Values it may copy to merge what is beside one `$ref` with what that leads to, and for all of those that pointers
 * lead through: real API descriptions have two such pointers at most.
 */
export const MAX_MERGED_VALUES = 2_000_000;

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
/** Keys it reads in a step to know whether there are others beside a `$ref`: all of them, each time it looks at that */
const KEYS = 5;
/** Copies that count as one step, each made of the one before */
const COPIES = 5;

/**
 * Entries of a list or map in the copies of an object, which a `description` beside each `$ref` to it makes: many APIs
 * have such, and reading an entry there costs this much of reading one that a `$ref` puts in its place
 */
const IN_A_COPY = 1 / 5;

/** Characters of an address, with those of the keys above it: real ones have a few hundred */
const MAX_ADDRESS = 14_000;

/** Levels of a document it walks */
const MAX_DEPTH = 500;

/** Spaces in a row: no real `$ref`, `$id` or key holds so many */
const SPACES = /\s{100}/;

/** Characters of a YAML document with merge keys, which takes as much memory as one of the largest without them */
const MAX_MERGED_CHARACTERS = 2_000_000;
/** Characters of all YAML documents that may have merge keys: the time to look for them and to read them adds up */
const MAX_ALL_MERGED_CHARACTERS = 10_000_000;

/** Why `ReferenceLimits` stopped `$RefParser`, carried out as the `cause` of its error */
export class ReferenceLimitError extends Error {
  constructor(reason: string, isOfSeveralDocuments = true) {
    const inOne = '. There is no such limit when the whole API is in one document, without a $ref to another one.';
    super(`Its references are too complex: ${reason}${isOfSeveralDocuments ? inOne : ''}`);
    this.name = 'ReferenceLimitError';
  }
}

/** What `$RefParser` has read, of which only the method that follows a pointer matters here */
interface Refs {
  _resolve(path: string, from: string, options: unknown, visited?: unknown, merges?: boolean): Pointer;
}

/** What following a pointer gave */
interface Pointer {
  value: unknown;
  /** Whether it leads back to itself, itself or through others: nothing is merged on its way then */
  circular: boolean;
  chainCircular: boolean;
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

const isObject = (value: unknown): value is Container => value !== null && typeof value === 'object';

const isContainer = (value: unknown): value is Container => isObject(value) && !ArrayBuffer.isView(value);

/** The entries of an object or a list, or the bytes of a file that is no document: `$RefParser` copies those too */
const entriesOf = (value: Container): number =>
  ArrayBuffer.isView(value) ? value.byteLength : Object.keys(value).length;

/** The entries of an object with those of the lists in it, which are copied with it */
export const weightOf = (value: Container): number =>
  Object.values(value).reduce<number>(
    (weight, child) => weight + (Array.isArray(child) ? child.length : 0),
    Object.keys(value).length,
  );

/**
 * The values `$RefParser` copies to merge what `holder` has beside its `$ref` with `target`, counted up to `most`. An
 * object both have is merged in turn.
 */
export function countMerge(holder: Container, target: Container, most: number): number {
  let values = 0;
  const pairs: [Container, Container][] = [[holder, target]];
  for (let pair = pairs.pop(); pair !== undefined && values <= most; pair = pairs.pop()) {
    const [own, other] = pair;
    const below = own !== holder;
    values += entriesOf(own);
    // A list takes the place of the other
    if (below && (Array.isArray(own) || Array.isArray(other))) continue;
    values += entriesOf(other);
    if (ArrayBuffer.isView(own)) continue;
    for (const [key, child] of Object.entries(own)) {
      if (!isObject(child)) continue;
      const met = Object.hasOwn(other, key) ? other[key] : undefined;
      if (isObject(met)) pairs.push([child, met]);
      else if (below && Array.isArray(child)) values += child.length;
    }
  }
  return values;
}

/** The most values `countMerge` can give when nobody knows what is beside the `$ref`, but that no object weighs more */
export function countAnyMerge(target: Container, weight: number, most: number): number {
  let values = 0;
  const objects = [target];
  for (let node = objects.pop(); node !== undefined && values <= most; node = objects.pop()) {
    values += entriesOf(node) + weight;
    // Nothing in a list is merged
    if (!isContainer(node) || (Array.isArray(node) && node !== target)) continue;
    for (const child of Object.values(node)) if (isObject(child)) objects.push(child);
  }
  return values;
}

/** A `$ref` that tells `onRead` which of the `holders` it is read from */
const observedReference = (holders: Map<object, unknown>, onRead: (holder: Container) => void): PropertyDescriptor => ({
  configurable: true,
  enumerable: true,
  get(this: Container) {
    onRead(this);
    return holders.get(this);
  },
  set(this: Container, value: unknown) {
    holders.set(this, value);
  },
});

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
  /** The values merged for what pointers lead through, which no count of copies sees */
  private mergedOnTheWay = 0;
  /** How many merges the pointer it follows now led through so far, without those of the pointers on its way */
  private merges = 0;
  /** The most `weightOf` gives for one object or list */
  private heaviest = 0;
  /** The value it came to last on its walk */
  private visiting: unknown;
  /** The object whose `$ref` it read last, of those in `holders` */
  private reading: Container | undefined;
  /** Every object with other keys beside its `$ref`, and that `$ref` */
  private readonly holders = new Map<Container, unknown>();
  /** The steps to read the keys of each, of those where that takes any */
  private readonly keySteps = new Map<Container, number>();
  private readonly observed = observedReference(this.holders, (holder) => {
    this.reading = holder;
    // Whether it follows the `$ref` or not
    this.spend(this.keySteps.get(holder) ?? 0);
  });
  /** The longest path of what has an address to resolve, and the most characters of `$id`s in one */
  private longest = 0;
  private ids = 0;
  /** Every container of the documents with its content, which it lacks while it is walked, and every copy without it */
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
  /** Those that a merge key repeats */
  private readonly merged = { values: 0 };
  /** The characters of the documents that have one */
  private mergedCharacters = 0;
  private readonly entries = new RepeatedEntries();
  private stopped: ReferenceLimitError | undefined;

  /** @param readsOthers whether `$RefParser` may read other documents: only then it needs the hosts they are on */
  constructor(private readonly readsOthers = true) {}

  /** Measures a document before `$RefParser` walks it */
  read(document: unknown): void {
    if (ArrayBuffer.isView(document)) this.heaviest = Math.max(this.heaviest, document.byteLength);
    else if (isContainer(document)) this.measure(document, { length: 0, ids: 0, spaces: false, draft4: false }, 0);
  }

  private measure(node: Container, above: Place, depth: number): Content {
    if (depth > MAX_DEPTH) this.stop(`a document is more than ${MAX_DEPTH} levels deep`);
    const { steps } = this;
    this.known.set(node, undefined);
    const place = this.arrive(node, above);
    const keys = Object.keys(node);
    const reach = place.length - above.length + lengthOf(node['$ref']);
    const content: Content = { values: keys.length, steps: 0, reach };
    this.values += keys.length;
    this.heaviest = Math.max(this.heaviest, weightOf(node));
    for (const key of keys) {
      const child = node[key];
      if (!isContainer(child)) continue;
      const below = { ...place, length: place.length + lengthOf(key) + 1, spaces: place.spaces || SPACES.test(key) };
      const held = this.known.has(child) ? this.repeat(child, below) : this.measure(child, below, depth + 1);
      content.values += held.values;
      if (held.reach > 0) content.reach = Math.max(content.reach, below.length + held.reach - above.length);
    }
    this.observe(node);
    content.steps = this.steps - steps;
    this.known.set(node, content);
    return content;
  }

  /** Counts a YAML alias at each place it leads to */
  private repeat(node: Container, place: Place): Content {
    const content = this.known.get(node);
    // It holds itself
    if (content === undefined) return { values: 0, steps: 0, reach: 0 };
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
    if (this.readsOthers && addresses.some(namesLongHost)) {
      this.stop(`a $ref or $id names a host of more than ${MAX_HOST_NAME} characters`);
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

  /** The parsers of `$RefParser`, each measuring the document it reads, and showing it to `visit`, before it is walked */
  parsers<T extends object>(parsers: T, visit: (document: unknown) => void): T {
    const measured = Object.entries(parsers as Record<string, DocumentParser>).map(([name, parser]) => [
      name,
      {
        ...parser,
        parse: async (file: { data: unknown }): Promise<unknown> => {
          // After an error the next parser is tried: none may read what was refused
          if (this.stopped !== undefined) throw this.stopped;
          const text = name === 'yaml' ? String(file.data) : '';
          const document = this.hasMergeKeys(text) ? this.merge(text) : await parser.parse(file);
          visit(document);
          this.read(document);
          return document;
        },
      },
    ]);
    return Object.fromEntries(measured) as T;
  }

  /** Whether a YAML document has merge keys. Each one that is searched for them counts, as that takes time too. */
  private hasMergeKeys(text: string): boolean {
    if (!mayHaveMergeKey(text)) return false;
    this.mergedCharacters += text.length;
    if (this.mergedCharacters > MAX_ALL_MERGED_CHARACTERS) {
      this.stop(`the YAML documents with "<<" have more than ${MAX_ALL_MERGED_CHARACTERS} characters`);
    }
    return hasMergeKey(text);
  }

  /** What a YAML document with merge keys holds: the parser of `$RefParser` reads one as a field called `<<` */
  private merge(text: string): unknown {
    if (text.length > MAX_MERGED_CHARACTERS) {
      this.stop(`a YAML document with merge keys has more than ${MAX_MERGED_CHARACTERS} characters`);
    }
    let document: unknown;
    try {
      // `%YAML 1.1` says nothing to the parser of `$RefParser`: `yes` is a text, and `2024-01-31` no date
      document = parseYamlText(text, this.merged, { schema: 'core', resolveKnownTags: true });
    } catch (error: unknown) {
      const { name, message } = error as Error;
      // A mistake of the text has an error of its own kind: any other says that a limit is passed
      if (/^(?:Parse)?Error$/.test(name)) this.stop(message, false);
      throw error;
    }
    if (this.merged.values > MAX_REPEATED_VALUES) {
      this.stop(`the merge keys of the YAML documents repeat more than ${MAX_REPEATED_VALUES} values`, false);
    }
    return document;
  }

  /** Makes `parser` count each reference it follows, once it has read every document */
  watch<T>(parser: T): T {
    const watched = parser as unknown as Parser;
    const { resolve } = watched;
    watched.resolve = async (...args) => {
      // A merge reads the `$ref`s of what it copies. `$RefParser` asks for this option before it begins and once it ends
      const { dereference } = args[2] as { dereference: object };
      Object.defineProperty(dereference, 'mergeKeys', {
        get: () => {
          this.reading = undefined;
          return true;
        },
      });
      const refs = await resolve.apply(watched, args);
      const follow = refs._resolve;
      refs._resolve = (path, from, options, visited, merges) => {
        // The walk follows the reference it came to, and a pointer those on its way
        const walking = visited === undefined;
        const holder = walking ? this.visiting : this.reading;
        this.reading = undefined;
        const hash = path.indexOf('#');
        const fragment = hash < 0 ? '' : path.slice(hash);
        const parts = fragment.split(/\/|%2f/i).length;
        const { around, merges: before } = this;
        this.spend(
          FOLLOW +
            (path.length + from.length + around + parts * this.ids) / ADDRESS_CHARACTERS +
            (parts * this.longestChain) / COPIES +
            (parts ** 2 * fragment.length) / POINTER_CHARACTERS,
        );
        this.around = from.length;
        this.merges = 0;
        const pointer = follow.call(refs, path, from, options, visited, merges);
        this.around = around;
        this.merges = before;
        const { value } = pointer;
        this.spend(isContainer(value) ? Object.keys(value).length : 0);
        if (isContainer(value)) {
          this.countNew(value);
          this.target = value;
        }
        if (!isObject(value)) return pointer;
        if (walking) {
          if (isObject(holder) && Object.keys(holder).length > 1) {
            this.checkMerged(countMerge(holder, value, MAX_MERGED_VALUES));
          }
        } else if (merges === true && !pointer.circular && !pointer.chainCircular) {
          this.merges++;
          const most = MAX_MERGED_VALUES - this.mergedOnTheWay;
          // Only a copy that was made on the way is not observed
          this.mergedOnTheWay += isObject(holder)
            ? countMerge(holder, value, most)
            : countAnyMerge(value, this.heaviest * this.merges, most);
          this.checkMerged(this.mergedOnTheWay);
        }
        return pointer;
      };
      return refs;
    };
    return parser;
  }

  /** Counts the path of a value it walks, which it writes with every reference on the way; it leaves none out */
  walked(path: string, value: unknown): false {
    this.visiting = value;
    this.spend(path.length / PATH_CHARACTERS);
    if (isContainer(value)) this.countNew(value);
    return false;
  }

  /** Counts a value that took the place of a reference */
  placed(value: unknown): void {
    this.spend(PLACE);
    if (isContainer(value)) this.countNew(value);
    if (typeof value === 'string') this.countEntries(value);
  }

  /**
   * Counts the lists and maps by names that the references of `document`, which are replaced now, put in more than one
   * place. An object with something beside its `$ref` is a copy, which holds those of what that leads to; its data, such
   * as an `enum`, is read by nothing but the tools.
   */
  replaced(document: object): void {
    const seen = new SeenByKeys();
    const visits: [object, Keys][] = [[document, 'fields']];
    for (const [holder, within] of visits) {
      const isCopy = this.known.get(holder) === undefined;
      for (const [key, value] of Object.entries(holder)) {
        const keys = keysBelow(within, key, value);
        if (!isContainer(value) || keys === 'extension') continue;
        if (Array.isArray(value) || keys === 'names' || keys === 'maps') {
          if (referenceIn(holder, key, value) !== undefined) this.countEntries(value);
          else if (isCopy && keys !== 'data') this.countEntries(value, IN_A_COPY);
        }
        if (seen.add(value, keys)) visits.push([value, keys]);
      }
    }
  }

  private countEntries(value: unknown, weight = 1): void {
    if (this.entries.add(value, weight)) return;
    this.stop(TOO_MANY_ENTRIES, false);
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
      this.heaviest = Math.max(this.heaviest, weightOf(node));
      this.observe(node);
      for (const child of children) if (isContainer(child)) stack.push(child);
    }
  }

  /** Makes an object with other keys beside its `$ref` tell when that is read: `$RefParser` has no hook that does */
  private observe(node: Container): void {
    const reference = node['$ref'];
    const keys = Object.keys(node).length;
    if (typeof reference !== 'string' || keys === 1) return;
    this.holders.set(node, reference);
    if (keys >= KEYS) this.keySteps.set(node, keys / KEYS);
    Object.defineProperty(node, '$ref', this.observed);
  }

  /** Makes every `$ref` a plain value again, once `$RefParser` is done */
  release(): void {
    for (const [holder, value] of this.holders) {
      Object.defineProperty(holder, '$ref', { value, writable: true, enumerable: true, configurable: true });
    }
  }

  /** `values` are counted before they are merged: it cannot be stopped in the middle of that */
  private checkMerged(values: number): void {
    if (values > MAX_MERGED_VALUES)
      this.stop(`merging the keys beside a $ref copies more than ${MAX_MERGED_VALUES} values`);
  }

  private spend(steps: number): void {
    this.steps += steps;
    const allowed = MAX_REFERENCE_STEPS + this.values * STEPS_PER_VALUE;
    if (this.steps > allowed) this.stop(`following them takes more than ${allowed} steps`);
  }

  private stop(reason: string, isOfSeveralDocuments = true): never {
    this.stopped = new ReferenceLimitError(reason, isOfSeveralDocuments);
    throw this.stopped;
  }
}
