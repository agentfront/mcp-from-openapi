/** Tests for the length of a value as JSON */
import { jsonLength } from '../json-length';

/* eslint-disable @typescript-eslint/no-explicit-any */

const written = (text: string): number => JSON.stringify(text).length;

describe('jsonLength', () => {
  const holed: unknown[] = [1, , 3];
  const values: unknown[] = [
    ['', 'a "b"\n', 0, -0, 1.5, -1e21, NaN, Infinity, true, false, null],
    [[], {}, [[]], [{}], { a: [] }, { a: {}, b: 1 }],
    [undefined, { a: undefined, b: () => 1, c: Symbol('c') }, [undefined, () => 1, Symbol('c')], holed],
    [new Date(0), { toJSON: () => 12 }, { toJSON: () => ({ a: [1] }) }, { toJSON: () => null }, { toJSON: 'text' }],
    { 'a "b"\n': { c: 'd' }, list: Array.from({ length: 20 }, (_, index) => index) },
  ];

  it.each(values.map((value) => [value]))('is the length of what JSON.stringify writes: %#', (value) => {
    expect(jsonLength(value, written)).toBe(JSON.stringify(value).length);
    for (const part of Object.values(value as object)) {
      expect(jsonLength(part, written)).toBe((JSON.stringify(part) ?? 'null').length);
    }
  });

  it('counts a part for each place it is in, and reads it once', () => {
    const wide = { list: Array.from({ length: 20 }, () => 'text') };
    let value: any = wide;
    for (let level = 0; level < 5; level++) value = [value, value.list ?? 1, value];
    const read = jest.fn(written);
    expect(jsonLength(value, read)).toBe(JSON.stringify(value).length);
    expect(read.mock.calls.filter(([text]) => text === 'list')).toHaveLength(1);
    expect(read.mock.calls.filter(([text]) => text === 'text')).toHaveLength(20);
  });

  it('refuses a value that holds itself', () => {
    const own: any = [{ a: 1 }];
    own.push([own]);
    expect(() => jsonLength(own, written)).toThrow(new TypeError('A value that holds itself cannot be written as JSON'));
  });
});
