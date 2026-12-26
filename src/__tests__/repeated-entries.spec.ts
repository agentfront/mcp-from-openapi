import { RepeatedEntries, TOO_MANY_ENTRIES } from '../repeated-entries';

const LIMIT = 500_000;

describe('RepeatedEntries', () => {
  /** How many times `value` can be put in a place after the first */
  const timesOf = (value: unknown, weight?: number): number => {
    const entries = new RepeatedEntries();
    let times = -1;
    while (entries.add(value, weight)) times++;
    return times;
  };
  const list = <T>(length: number, entry: T): T[] => Array.from({ length }, () => entry);

  it('counts the entries of a list, and the characters of the texts in it', () => {
    expect(timesOf(list(1_000, 1))).toBe(LIMIT / 1_000);
    expect(timesOf(list(1_000, ''))).toBe(LIMIT / 1_000);
    // Ten characters are as much as an entry
    expect(timesOf(list(1_000, 'a'.repeat(90)))).toBe(LIMIT / 10_000);
    // An object is read once itself, whatever is in it
    expect(timesOf(list(1_000, { of: list(1_000, 1) }))).toBe(LIMIT / 1_000);
    // Where reading an entry costs less
    expect(timesOf(list(1_000, 1), 1 / 4)).toBe(LIMIT / 250);
  });

  it('counts a map by its names, a text by its characters, and any other value as one entry', () => {
    expect(timesOf(Object.fromEntries(list(1_000, 0).map((_, index) => [String(1_000 + index).padEnd(10), {}])))).toBe(
      LIMIT / 2_000,
    );
    expect(timesOf({ required: list(999, 1) })).toBe(Math.floor(LIMIT / (1 + 0.8 + 999)));
    expect(timesOf('a'.repeat(1_000_000))).toBe(5);
    expect(timesOf(null)).toBe(LIMIT);
  });

  it('counts the lists in a list each time, at any depth', () => {
    let nested: unknown[] = list(10, 1);
    for (let level = 0; level < 10; level++) nested = [nested, nested];
    // 2^10 times the 10 entries, and the 2 of each list above
    expect(timesOf(nested)).toBe(Math.floor(LIMIT / (10 * 1_024 + 2 * 1_023)));

    let deep: unknown[] = [];
    for (let level = 0; level < 100_000; level++) deep = [deep];
    expect(timesOf(deep)).toBe(LIMIT / 100_000);
  });

  it('counts a list in itself once', () => {
    const itself: unknown[] = list(998, 1);
    const other: unknown[] = [itself];
    itself.push(itself, other);
    expect(timesOf(itself)).toBe(Math.floor(LIMIT / 1_001));
  });

  it('adds up what is put in different places, and says why it stops', () => {
    const entries = new RepeatedEntries();
    const values = [list(300_000, 1), 'a'.repeat(2_000_000), 1];
    expect(values.map((value) => entries.add(value))).toEqual([true, true, true]);
    expect(values.map((value) => entries.add(value))).toEqual([true, true, false]);
    expect(TOO_MANY_ENTRIES).toBe('the lists, maps and texts they repeat have more than 500000 entries');
  });
});
