/**
 * `read` that computes its result once for each key. Internal: not part of
 * the barrel.
 */
export function once<K, T>(read: (key: K) => T): (key: K) => T {
  const known = new Map<K, T>();
  return (key) => {
    if (!known.has(key)) known.set(key, read(key));
    return known.get(key) as T;
  };
}
