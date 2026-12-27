/**
 * How much of a document its references repeat.
 *
 * A schema or another component is read once, however many `$ref`s name it. A
 * list, a map by names or a text is a part of what holds it
 * (`required: { $ref: '#/x-names' }`), and is read again at each place. So
 * those of a document may have only so many entries together.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { MAX_REPEATED_VALUES } from './json-copy';

/** Why a document is refused, after `Its references are too complex: `. The real APIs we know come to 5,000 at most */
export const TOO_MANY_ENTRIES = `the lists, maps and texts they repeat have more than ${MAX_REPEATED_VALUES} entries`;

/** Reading this many characters costs as much as reading an entry */
const CHARACTERS = 10;

/** Counts the lists, maps by names and texts that the references of one document put in their places */
export class RepeatedEntries {
  private entries = 0;
  private readonly known = new Set<unknown>();
  private readonly sizes = new Map<object, number>();

  /**
   * Counts `value` at one more place, the first of which is free, each entry as `weight`, and tells whether the
   * document still is within the limit
   */
  add(value: unknown, weight = 1): boolean {
    if (this.known.has(value)) this.entries += this.sizeOf(value) * weight;
    else this.known.add(value);
    return this.entries <= MAX_REPEATED_VALUES;
  }

  /** The entries of `value` with those of every list in it. Another object in it is one: it is read once itself */
  private sizeOf(value: unknown): number {
    if (typeof value === 'string') return value.length / CHARACTERS;
    if (value === null || typeof value !== 'object') return 1;
    const { sizes } = this;
    // A stack, as lists can hold one another to any depth. One in itself counts once
    const stack: object[] = [value];
    const open = new Set<object>();
    for (let node = stack.at(-1); node !== undefined; node = stack.at(-1)) {
      if (sizes.has(node)) stack.pop();
      else if (open.has(node)) {
        stack.pop();
        sizes.set(node, this.count(node));
      } else {
        open.add(node);
        for (const entry of Object.values(node)) {
          if (Array.isArray(entry) && !sizes.has(entry) && !open.has(entry)) stack.push(entry);
        }
      }
    }
    return sizes.get(value) as number;
  }

  /** The entries of one list or map whose lists are counted */
  private count(node: object): number {
    let size = 0;
    for (const [name, entry] of Object.entries(node)) {
      size += 1 + (Array.isArray(node) ? 0 : name.length / CHARACTERS);
      if (typeof entry === 'string') size += entry.length / CHARACTERS;
      else if (Array.isArray(entry)) size += this.sizes.get(entry) ?? 0;
    }
    return size;
  }
}
