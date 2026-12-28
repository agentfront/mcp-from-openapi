/**
 * How long a value is as JSON, without writing it: a schema can hold one long text, or one large part, in thousands of
 * places, and is then small in memory and too long to write.
 *
 * @module
 */

/** A list or map being read: the lists and maps it holds, and the characters of what was read of it */
interface LengthFrame {
  readonly value: object;
  readonly nested: readonly object[];
  next: number;
  length: number;
}

/** Up to how many parts a list or map without another in it is read again where it is met again */
const FEW_PARTS = 8;

/** What JSON has no form for: left out of a map, and `null` in a list */
const isUnwritten = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

/** The characters of a value that is no text, list or map */
function plainLength(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).length : 4;
  return isUnwritten(value) ? 4 : String(value).length;
}

/**
 * The characters `JSON.stringify(root)` writes, when a text takes `textLength(text)`, quotes included. A list or map is
 * read once, however many hold it, and at any depth. One that holds itself is a `TypeError`, as for `JSON.stringify`.
 */
export function jsonLength(root: unknown, textLength: (text: string) => number): number {
  const known = new Map<object, number>();
  /** The lists and maps that hold the one read now */
  const holders = new Set<object>();

  /** The length of `value`, or `undefined` for one with others in it: a frame reads them first */
  const read = (value: object, frames: LengthFrame[]): number | undefined => {
    const length = known.get(value);
    if (length !== undefined) return length;
    if (holders.has(value)) throw new TypeError('A value that holds itself cannot be written as JSON');

    const { toJSON } = value as { toJSON?: unknown };
    const written: unknown = typeof toJSON === 'function' ? toJSON.call(value) : value;
    if (typeof written === 'string') return textLength(written);
    if (typeof written !== 'object' || written === null) return plainLength(written);

    const nested: object[] = [];
    let characters = 0;
    let parts = 0;
    const add = (part: unknown): void => {
      parts++;
      if (typeof part === 'string') characters += textLength(part);
      else if (typeof part === 'object' && part !== null) nested.push(part);
      else characters += plainLength(part);
    };
    if (Array.isArray(written)) {
      for (const part of written) add(part);
    } else {
      for (const name of Object.keys(written)) {
        const part = (written as Record<string, unknown>)[name];
        if (isUnwritten(part)) continue;
        characters += textLength(name) + 1;
        add(part);
      }
    }
    // `[1,2]` and `{"a":1}`: one character to open, and one after each part
    characters += Math.max(2, parts + 1);
    if (nested.length === 0) {
      if (parts > FEW_PARTS) known.set(value, characters);
      return characters;
    }
    holders.add(value);
    frames.push({ value, nested, next: 0, length: characters });
    return undefined;
  };

  if (typeof root === 'string') return textLength(root);
  if (typeof root !== 'object' || root === null) return plainLength(root);
  const frames: LengthFrame[] = [{ value: [], nested: [root], next: 0, length: 0 }];
  for (;;) {
    const frame = frames[frames.length - 1];
    if (frame.next < frame.nested.length) {
      const length = read(frame.nested[frame.next], frames);
      if (length === undefined) continue;
      frame.next++;
      frame.length += length;
    } else if (frames.length === 1) {
      return frame.length;
    } else {
      frames.pop();
      holders.delete(frame.value);
      known.set(frame.value, frame.length);
    }
  }
}
