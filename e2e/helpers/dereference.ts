/**
 * A dereferencer to compare the library with, for documents we wrote or vendored: it shares no code with it, and
 * knows neither URLs, nor names of schemas, nor keys beside a `$ref`.
 */
import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import * as yaml from 'yaml';

type Container = Record<string, unknown>;
interface Found {
  value: unknown;
  /** The file `value` stands in */
  file: string;
}

const isContainer = (value: unknown): value is Container => value !== null && typeof value === 'object';

/** The document in `file` with every `$ref` replaced by the very object it leads to, in other files too */
export function dereferenceFile(file: string): unknown {
  const documents = new Map<string, unknown>();
  const documentIn = (path: string): unknown => {
    if (!documents.has(path)) documents.set(path, yaml.parse(readFileSync(path, 'utf8')));
    return documents.get(path);
  };
  const endOf = ({ value, file: from }: Found): Found => {
    if (!isContainer(value) || typeof value['$ref'] !== 'string') return { value, file: from };
    const [name, pointer = ''] = value['$ref'].split('#');
    const path = name === '' ? from : resolve(dirname(from), decodeURIComponent(name));
    let found = endOf({ value: documentIn(path), file: path });
    for (const token of pointer.split('/').slice(1)) {
      const key = decodeURIComponent(token).replace(/~1/g, '/').replace(/~0/g, '~');
      if (!isContainer(found.value) || !(key in found.value)) throw new Error(`${value['$ref']} in ${from} leads nowhere`);
      found = endOf({ value: found.value[key], file: found.file });
    }
    return found;
  };

  const root = endOf({ value: documentIn(file), file });
  const seen = new Set<unknown>();
  const walk = ({ value, file: from }: Found): void => {
    if (!isContainer(value) || seen.has(value)) return;
    seen.add(value);
    // All are found before any is replaced, as a pointer can lead through another reference
    const children = Object.entries(value).map(([key, child]) => [key, endOf({ value: child, file: from })] as const);
    for (const [, child] of children) walk(child);
    places.push(() => {
      for (const [key, child] of children) value[key] = child.value;
    });
  };
  const places: Array<() => void> = [];
  walk(root);
  for (const place of places) place();
  return root.value;
}
