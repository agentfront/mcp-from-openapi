/**
 * Tests for `once`, which keeps the result of a read for each key
 */

import { LONGEST_KEY, once } from '../once';

describe('once', () => {
  const counted = () => {
    const keys: unknown[] = [];
    return { keys, read: once((key: unknown) => void keys.push(key)) };
  };

  it('reads each key once, also when it finds nothing', () => {
    const { keys, read } = counted();
    const object = {};
    for (const key of [object, 'text', undefined, object, 'text', undefined, {}]) read(key);

    expect(keys).toEqual([object, 'text', undefined, {}]);
  });

  it('gives the result of the first read', () => {
    const read = once((key: string) => [key]);

    expect(read('a')).toBe(read('a'));
    expect(read('a')).not.toBe(read('b'));
  });

  it('reads a text too long for a key each time', () => {
    const { keys, read } = counted();
    const [longest, longer] = [LONGEST_KEY, LONGEST_KEY + 1].map((length) => 'x'.repeat(length));
    for (const key of [longest, longer, longest, longer]) read(key);

    expect(keys).toEqual([longest, longer, longer]);
  });
});
