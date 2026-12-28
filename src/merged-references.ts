/**
 * What the references of an API over several documents become.
 *
 * Every reference is followed before any is replaced, each one once, so the
 * work grows with the size of the documents, however the references lead
 * through one another.
 *
 * What stands beside a `$ref` is merged with what that leads to, and wins. An
 * object that both have is merged in turn. (In an API in one document it is
 * dropped, or applied together, as the version of OpenAPI says.)
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { isSpecObject, setOwnProperty } from 'openapi-spec';
import { memberOf, type Place } from './places';
import { MAX_COPIED_VALUES, ReferenceLimitError } from './reference-limits';
import { SeenByKeys, keysBelow, type Keys } from './reference-places';
import { recordReferenceSite, recordReferenceValue, referenceIn } from './reference-sites';
import { MissingTargetError, isContainer, type Container, type ReferencedDocuments } from './referenced-documents';
import { RepeatedEntries, TOO_MANY_ENTRIES } from './repeated-entries';

/** Characters that may be compared to find keys whose slashes are not escaped: real APIs need a few thousand */
const MAX_SEARCHED = 100_000_000;

/**
 * Entries of a list or map in the copies of an object, which a `description` beside each `$ref` to it makes: many APIs
 * have such, and reading an entry there costs this much of reading one that a `$ref` puts in its place
 */
const IN_A_COPY = 1 / 5;

/** A reference that is followed: `value` is what its first `next` keys lead to */
interface Pointer {
  readonly reference: Container;
  readonly tokens: readonly string[];
  /** `tokens` as the reference has them, for a message */
  readonly written: string;
  next: number;
  value: unknown;
  /**
   * Whether `value` is a `$ref` that leads back to itself: it stays, and is not followed again. One that is read by a
   * name reads as any value instead, as in an API in one document.
   */
  isCircular: boolean;
  /** As in `End`, for `value` */
  isByName: boolean;
  copiedBy?: Container;
}

/** An object to fill with `own`, which has already what `other` has */
interface Merge {
  readonly into: Container;
  readonly own: Container;
  readonly other: Container;
}

/** What a reference becomes */
interface End {
  readonly value: unknown;
  readonly isCircular: boolean;
  /** Whether the way leads through a reference that is read by a name, which drops all that stands beside a `$ref` */
  readonly isByName: boolean;
  /** The first reference on the way that has something beside its `$ref`, when `value` is the copy made for that */
  readonly copiedBy?: Container;
}

/** A container whose keys are read, the next of which is `next` */
interface Visit {
  readonly container: Container;
  readonly keys: readonly string[];
  next: number;
  /** Where the reference leads that `container` is a copy for (`PlacedCopies`) */
  readonly address?: string;
  /** The reference that `container` takes the place of */
  readonly reference?: Container;
}

/**
 * The copies that references without anything beside them get: those that lead to an object with something beside its
 * own `$ref`. All that lead to one address share a copy. Those within that copy share another, so a tool can tell the
 * first time that a schema leads back to itself from the second.
 */
class PlacedCopies {
  private readonly placed = new Map<string, { readonly first: Container; second?: Container; isRead: boolean }>();

  copy(address: string, end: Container, another: (end: Container) => Container): Container {
    const copies = this.placed.get(address);
    if (copies === undefined) {
      const first = another(end);
      this.placed.set(address, { first, isRead: false });
      return first;
    }
    if (copies.isRead) return copies.first;
    copies.second ??= another(end);
    return copies.second;
  }

  /** `copy` has been read with all that is in it */
  finish(address: string, copy: Container): void {
    const copies = this.placed.get(address);
    if (copies?.first === copy) copies.isRead = true;
  }
}

const entriesOf = (value: Container): number =>
  ArrayBuffer.isView(value) ? value.byteLength : Object.keys(value).length;

const isObject = (value: unknown): value is Container => value !== null && typeof value === 'object';

/** Copies the keys of `from`, one named `__proto__` as any other */
const fill = (into: Container, from: Container): void => {
  for (const key of Object.keys(from)) setOwnProperty(into, key, from[key]);
};

export class MergedReferences {
  /** What each reference becomes, `undefined` while it is followed */
  private readonly ends = new Map<Container, End | undefined>();
  /** Every copy with the objects of the documents it is made of, the first of which wins */
  private readonly copies = new Map<object, readonly object[]>();
  /** The copies by those objects */
  private readonly known = new Map<string, Container>();
  private readonly numbers = new Map<object, number>();
  private merged = 0;
  private searched = 0;

  /** `named` has the places of the references that are read by a name of a schema (`schemaTargets`) */
  constructor(
    private readonly documents: ReferencedDocuments,
    private readonly named: Map<object, Place>,
  ) {}

  /** Replaces every reference that `root` leads to, and returns what `root` becomes when it is one itself */
  replaceIn(root: object): unknown {
    const top: Container = { document: root };
    const places: { container: Container; key: string; ref: string; end: unknown }[] = [];
    const seen = new Set<unknown>([top]);
    const visits: Visit[] = [{ container: top, keys: ['document'], next: 0 }];
    const placed = new PlacedCopies();
    const replaced = new Set<Container>();
    for (let visit = visits.at(-1); visit !== undefined; visit = visits.at(-1)) {
      const { container, keys } = visit;
      if (visit.next === keys.length) {
        visits.pop();
        if (visit.address !== undefined) placed.finish(visit.address, container);
        if (visit.reference !== undefined) replaced.add(visit.reference);
        continue;
      }
      const key = keys[visit.next++];
      let value = container[key];
      let address: string | undefined;
      let reference: Container | undefined;
      if (this.isReference(value)) {
        reference = value;
        const { value: end, copiedBy } = this.endOf(reference);
        value = end;
        if (copiedBy !== undefined && copiedBy !== reference && !replaced.has(copiedBy)) {
          address = this.documents.routeOf(reference).address;
          value = placed.copy(address, end as Container, (copy) => this.again(copy));
        }
        places.push({ container, key, ref: reference['$ref'] as string, end: value });
      }
      if (isContainer(value) && !seen.has(value)) {
        seen.add(value);
        visits.push({ container: value, keys: Object.keys(value), next: 0, address, reference });
      } else if (reference !== undefined) replaced.add(reference);
    }
    for (const { container, key, ref, end } of places) {
      setOwnProperty(container, key, end);
      recordReferenceSite(container, key, ref, end);
      recordReferenceValue(end, ref);
    }
    this.countRepeated(top);
    return top['document'];
  }

  private isReference(value: unknown): value is Container {
    return this.documents.isFollowed(value) || this.named.has(value as object);
  }

  /** What `reference` becomes. No recursion: references can lead through one another in a chain of any length. */
  private endOf(reference: Container): End {
    const pointers: Pointer[] = [];
    if (!this.ends.has(reference)) pointers.push(this.start(reference));
    for (let pointer = pointers.at(-1); pointer !== undefined; pointer = pointers.at(-1)) {
      const first = this.advance(pointer);
      if (first !== undefined) {
        pointers.push(this.start(first));
        continue;
      }
      const { value: target, isCircular, isByName, copiedBy } = pointer;
      const value = isByName ? target : this.merge(pointer.reference, target);
      const end = { value, isCircular, isByName, copiedBy: value === target ? copiedBy : pointer.reference };
      this.ends.set(pointer.reference, end);
      pointers.pop();
    }
    return this.ends.get(reference) as End;
  }

  private start(reference: Container): Pointer {
    this.ends.set(reference, undefined);
    const place = this.named.get(reference);
    const isByName = place !== undefined;
    const named = { value: place?.value, tokens: [], fragment: '' };
    const { value, tokens, fragment } = isByName ? named : this.documents.routeOf(reference);
    return { reference, tokens, written: fragment, next: 0, value, isCircular: false, isByName };
  }

  /** Follows `pointer` to its end, or to a reference that has to be followed first, which is returned */
  private advance(pointer: Pointer): Container | undefined {
    for (;;) {
      const { value } = pointer;
      if (!pointer.isCircular && this.isReference(value)) {
        if (!this.ends.has(value)) return value;
        const end = this.ends.get(value);
        if (end !== undefined) {
          pointer.value = end.value;
          pointer.isByName ||= end.isByName;
          pointer.copiedBy = end.copiedBy;
        } else if (this.named.has(value)) pointer.value = {};
        pointer.isCircular = end?.isCircular ?? !this.named.has(value);
        continue;
      }
      if (pointer.next === pointer.tokens.length) return undefined;
      this.step(pointer);
      pointer.isCircular = false;
      pointer.isByName = false;
      pointer.copiedBy = undefined;
    }
  }

  /** Goes on to the next key, which can be several when a slash in it is not escaped */
  private step(pointer: Pointer): void {
    const { tokens, next, value } = pointer;
    const token = tokens[next];
    if (isObject(value)) {
      const found = memberOf(value, token);
      const isLast = next === tokens.length - 1;
      const count = found === undefined || (found === null && isLast) ? this.joined(value, tokens, next) : 1;
      if (count > 1 || found !== undefined) {
        pointer.value = count > 1 ? value[tokens.slice(next, next + count).join('/')] : found;
        pointer.next += count;
        return;
      }
    }
    throw new MissingTargetError(`Missing $ref pointer "#${pointer.written}". Token "${token}" does not exist.`);
  }

  /** How many of the `tokens` from `next` on are one key of `value`: the most that are, or one */
  private joined(value: Container, tokens: readonly string[], next: number): number {
    for (let end = tokens.length; end > next + 1; end--) {
      const key = tokens.slice(next, end).join('/');
      this.searched += key.length;
      if (this.searched > MAX_SEARCHED) {
        throw new ReferenceLimitError('their pointers have too many keys that no document has');
      }
      if (Object.hasOwn(value, key) && value[key] !== undefined) return end - next;
    }
    return 1;
  }

  /**
   * `target` with what `reference` has beside its `$ref`, or `target` itself when that is nothing, or when `target` is
   * no object: a list has no place for keys
   */
  private merge(reference: Container, target: unknown): unknown {
    const { $ref: _, ...own } = reference;
    if (!isObject(target) || Array.isArray(target) || Object.keys(own).length === 0) return target;
    const { copy, isNew } = this.copyOf(reference, target, 'keys');
    if (!isNew) return copy;
    this.count(entriesOf(own) + entriesOf(target));
    this.follow(copy, target);
    fill(copy, own);
    const merges: Merge[] = [];
    for (const key of Object.keys(target)) {
      const other = target[key];
      if (!Object.hasOwn(copy, key)) setOwnProperty(copy, key, other);
      else if (isObject(copy[key]) && isObject(other)) setOwnProperty(copy, key, this.both(copy[key], other, merges));
    }
    // The list grows while it is read
    for (const { into, own: one, other } of merges) {
      for (const key of Object.keys(one)) {
        const value = one[key];
        const met = Object.hasOwn(other, key) ? other[key] : undefined;
        const isMerged = isObject(value) && (Array.isArray(value) || isObject(met));
        setOwnProperty(into, key, isMerged ? this.both(value, isObject(met) ? met : {}, merges) : value);
      }
    }
    return copy;
  }

  /** A copy of `own`, or of `other` that `merges` will fill with `own`. A list takes the place of the other value. */
  private both(own: Container, other: Container, merges: Merge[]): Container {
    if (Array.isArray(own) || Array.isArray(other)) {
      this.count(entriesOf(own));
      const copy = (Array.isArray(own) ? [...own] : { ...own }) as Container;
      this.follow(copy, own);
      return copy;
    }
    const { copy, isNew } = this.copyOf(own, other, 'object');
    if (!isNew) return copy;
    this.count(entriesOf(own) + entriesOf(other));
    fill(copy, other);
    this.follow(copy, Object.hasOwn(own, '$ref') ? own : other);
    merges.push({ into: copy, own, other });
    return copy;
  }

  /**
   * The copy that has `own`, or only the keys beside its `$ref`, over `other`: a new one, to be filled, when there is
   * none yet. What is in a copy already changes nothing when it is put over it once more. So a schema that leads back
   * to itself through what is beside its references has an end.
   */
  private copyOf(own: Container, other: Container, use: 'keys' | 'object'): { copy: Container; isNew: boolean } {
    const parts = new Set([...(this.copies.get(own) ?? [own]), ...(this.copies.get(other) ?? [other])]);
    this.count(parts.size);
    const numbers = [...parts].map((part) => {
      const number = this.numbers.get(part) ?? this.numbers.size;
      this.numbers.set(part, number);
      return number;
    });
    const name = `${use} ${numbers.join(' ')}`;
    const met = this.known.get(name);
    if (met !== undefined) return { copy: met, isNew: false };
    const copy: Container = {};
    this.copies.set(copy, [...parts]);
    this.known.set(name, copy);
    return { copy, isNew: true };
  }

  /** Has the `$ref` of `copy`, if it holds one, read as that of `original` */
  private follow(copy: Container, original: Container): void {
    this.documents.copied(copy, original);
    const place = this.named.get(original);
    if (place !== undefined) this.named.set(copy, place);
  }

  /** One more copy that is the same as `copy` */
  private again(copy: Container): Container {
    this.count(entriesOf(copy));
    const another = { ...copy };
    this.follow(another, copy);
    this.copies.set(another, this.copies.get(copy) as readonly object[]);
    return another;
  }

  private count(values: number): void {
    this.merged += values;
    if (this.merged > MAX_COPIED_VALUES) {
      throw new ReferenceLimitError(`merging the keys beside a $ref copies more than ${MAX_COPIED_VALUES} values`);
    }
  }

  /**
   * Counts the lists, the maps by names and the texts that references put in more than one place. An object with
   * something beside its `$ref` is a copy, which holds those of what that leads to; its data, such as an `enum`, is
   * read by nothing but the tools.
   */
  private countRepeated(top: Container): void {
    const repeated = new RepeatedEntries();
    const seen = new SeenByKeys();
    const visits: [object, Keys][] = [[top, 'names']];
    for (const [holder, within] of visits) {
      const isCopy = this.copies.has(holder);
      for (const [key, value] of Object.entries(holder)) {
        const keys = keysBelow(within, key, value);
        const isPut = referenceIn(holder, key, value) !== undefined;
        const isPart = typeof value === 'string' || Array.isArray(value) || keys === 'names' || keys === 'maps';
        const isWithin =
          keys === 'extension' ||
          !isPart ||
          !(isPut || (isCopy && isContainer(value) && keys !== 'data')) ||
          repeated.add(value, isPut ? 1 : IN_A_COPY);
        if (!isWithin) throw new ReferenceLimitError(TOO_MANY_ENTRIES, false);
        if (isContainer(value) && keys !== 'extension' && seen.add(value, keys)) visits.push([value, keys]);
      }
    }
  }
}

/** The document that `value` is: one whose root is a `$ref` to something that is no object has nothing in it */
export const documentOf = (value: unknown): object => (isSpecObject(value) ? value : {});
