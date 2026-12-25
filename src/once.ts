/** The longest text to look up in a map: engines tell texts past 16,383 characters apart only by comparing them */
export const LONGEST_KEY = 10_000;

/**
 * `read` that computes its result once for each key, and for a text past
 * `LONGEST_KEY` each time. Internal: not part of the barrel.
 */
export function once<K, T>(read: (key: K) => T): (key: K) => T {
  const known = new Map<K, T>();
  return (key) => {
    if (typeof key === 'string' && key.length > LONGEST_KEY) return read(key);
    if (!known.has(key)) known.set(key, read(key));
    return known.get(key) as T;
  };
}
