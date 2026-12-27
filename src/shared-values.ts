/**
 * How much the operations of a document share. A path item, a request body or
 * a response that many `$ref`s name is there once, and so are the servers and
 * the security of the document, but it is read again for each operation that
 * has it. A document of a few hundred kilobytes could take minutes that way.
 *
 * @module
 */
import { isSpecObject, listOperations, ownProperty, type OperationLayout } from 'openapi-spec';
import { ParseError } from './errors';
import { MAX_REPEATED_VALUES } from './json-copy';
import { pathEntries } from './operation-fields';
import { undescribed } from './reference-sites';
import { DEFAULT_MAX_SCHEMA_NODES } from './schema-builder';
import { isReferenceObject, type OpenAPIDocument } from './types';

/** An operation may share up to this many values that do not count: reading them costs less than making the tool */
const SMALL = 100;

/** Making a tool costs as much as reading this many values */
const TOOL = 50;

/** Copying the servers a tool takes from its path item or the document costs this much of reading as many other values */
const OF_SERVERS = 1 / 5;

/** Reading 100 characters of text, each one with its quotes and comma, costs as much as reading a value */
const textSize = (text: string): number => (text.length + 3) / 100;

/**
 * What is read of a value: `all` of it (a name, or what a tool copies, which
 * has a limit of its own), all of it `without limit`, every entry of a list or
 * map (`[...]`, a long key by its length), or some members of an object
 * (`{...}`).
 */
type Reading = 'all' | 'without limit' | readonly [Reading?] | { readonly [member: string]: Reading };

const MEMBERS: Reading = [];
const CONTENT: Reading = [{ encoding: 'all' }];
const PARAMETERS: Reading = [{ name: 'all', in: 'all', content: CONTENT }];
const SERVERS: Reading = [{ variables: 'all' }];
/** The scopes are read before a tool copies them: a list can name one map of them thousands of times */
const SECURITY: Reading = [['without limit']];

/** What is read of each operation. Its schemas are not here: they have limits of their own (`maxSchemaNodes`) */
const OPERATION: Reading = {
  operationId: 'all',
  tags: 'all',
  externalDocs: 'all',
  'x-speakeasy-mcp': { name: 'all' },
  'x-mcp': { name: 'all', meta: 'all', icons: 'all' },
  'x-frontmcp': 'all',
  parameters: PARAMETERS,
  requestBody: { content: CONTENT },
  responses: [{ content: CONTENT }],
  servers: SERVERS,
  security: SECURITY,
};
/** What validation reads of a path item once, and generation for each operation */
const PATH_ITEM: Reading = { parameters: PARAMETERS, servers: SERVERS };
/** The lists generation takes from the path item or the document for each operation without its own */
const ITS_PARAMETERS: Reading = { parameters: PARAMETERS };
const ITS_SERVERS: Reading = { servers: SERVERS };
const ITS_SECURITY: Reading = { security: SECURITY };

/**
 * Refuses a document whose operations share more than `MAX_REPEATED_VALUES`
 * values, each counted for every operation that has it after the first. The
 * real APIs we know come to none, one of 18,000 operations included.
 *
 * `layout` says which operations the document has, `read` gives what a
 * Reference Object names where the reader follows it, and `generating` is
 * whether tools are made of the operations, or they are only validated.
 * `maxSchemaNodes` is the most values the caller lets one tool copy.
 */
export function assertBoundedOperations(
  document: OpenAPIDocument,
  layout: OperationLayout,
  read: (value: unknown) => unknown,
  generating: boolean,
  maxSchemaNodes = DEFAULT_MAX_SCHEMA_NODES,
): void {
  const maxCopied = Math.max(maxSchemaNodes, DEFAULT_MAX_SCHEMA_NODES);
  let repeated = 0;
  const repeat = (values: number, cost = 1, free = SMALL): void => {
    if (values > free) repeated += values * cost;
    if (repeated <= MAX_REPEATED_VALUES) return;
    throw new ParseError(
      `The operations of the document share more than ${MAX_REPEATED_VALUES} values, which are read again for each of ` +
        'them: what many $refs name, such as a path item, a request body or a response, or the path, parameters, servers ' +
        'and security that operations have together',
      { maxRepeatedValues: MAX_REPEATED_VALUES },
    );
  };

  const readings = new Map<unknown, Map<object, number>>();
  /** What `count` gives for `object`, counted once: where it is read again, its values are repeated */
  const once = (reading: unknown, described: object, count: () => number): number => {
    // A copy that a `$ref` with a text beside it became holds the same
    const object = undescribed(described);
    let sizes = readings.get(reading);
    if (sizes === undefined) readings.set(reading, (sizes = new Map()));
    const known = sizes.get(object);
    // The parameters of a path item are merged with those of each operation, also the ones that are no input of its tool
    if (known !== undefined) repeat(known, reading === ITS_SERVERS ? OF_SERVERS : 1, reading === ITS_PARAMETERS ? 0 : SMALL);
    const size = known ?? count();
    sizes.set(object, size);
    return size;
  };

  const seen = new Set<object>();
  /**
   * Everything a copy of `value` holds. An object that an earlier copy holds
   * too, at any depth, is copied again; one inside itself is left out.
   */
  const sizeOfAll = (value: object, most: number): number => {
    // The objects around the one being read; each is on the stack a second time, below what it holds
    const around = new Set<object>();
    const objects = [value];
    let size = 0;
    let again = 0;
    for (let object = objects.pop(); object !== undefined; object = objects.pop()) {
      if (around.delete(object)) continue;
      around.add(object);
      objects.push(object);
      let values = 0;
      for (const entry of Object.values(object)) {
        values += typeof entry === 'string' && Array.isArray(object) ? textSize(entry) : 1;
        if (typeof entry === 'object' && entry !== null && !around.has(entry)) objects.push(entry);
      }
      size += values;
      if (seen.has(object)) again += values;
      seen.add(object);
      // A tool copies no more: past `maxSchemaNodes` it fails, and not the run. Without that limit (`Infinity`) shared
      // values could expand without end, so reading stops where the document is refused.
      if (size > most || again > MAX_REPEATED_VALUES) break;
    }
    repeat(again);
    return size;
  };

  const sizeOf = (written: unknown, reading: Reading | undefined): number => {
    const value = read(written);
    if (typeof value === 'string') return typeof reading === 'string' ? textSize(value) : 0;
    if (typeof value !== 'object' || value === null || reading === undefined) return 0;
    return once(reading, value, () => {
      if (typeof reading === 'string') return sizeOfAll(value, reading === 'all' ? maxCopied : Infinity);
      let size = 0;
      if (reading instanceof Array) {
        for (const [key, entry] of Object.entries(value)) {
          size += 1 + Math.floor(textSize(key)) + sizeOf(entry, reading[0]);
        }
      } else {
        for (const [member, of] of Object.entries(reading)) size += sizeOf(ownProperty(value, member), of);
      }
      return size;
    });
  };

  const withServers = new Map<unknown, boolean>();
  /** Whether `owner` has a server of its own: the lists after the first that has one are not read */
  const hasServer = (owner: object): boolean => {
    const servers = ownProperty(owner, 'servers');
    let has = withServers.get(servers);
    if (has === undefined) withServers.set(servers, (has = Array.isArray(servers) && servers.some(isSpecObject)));
    return has;
  };

  const operationsRead = new Set<object>();
  for (const [path, pathItem] of pathEntries(document.paths)) {
    if (!isSpecObject(pathItem) || isReferenceObject(pathItem)) continue;
    const { operations } = listOperations(pathItem, { layout });
    once('path item', pathItem, () => {
      let size = generating ? 0 : sizeOf(pathItem, PATH_ITEM);
      // Path items can share their operations too
      repeat(TOOL * operations.filter(({ operation }) => operationsRead.has(undescribed(operation))).length);
      for (const { operation } of operations) {
        operationsRead.add(undescribed(operation));
        size += TOOL + sizeOf(operation, MEMBERS) + sizeOf(operation, OPERATION);
        if (!generating) continue;
        size += sizeOf(pathItem, ITS_PARAMETERS);
        if (!Array.isArray(ownProperty(operation, 'security'))) size += sizeOf(document, ITS_SECURITY);
        if (hasServer(operation)) continue;
        size += sizeOf(pathItem, ITS_SERVERS);
        if (!hasServer(pathItem)) size += sizeOf(document, ITS_SERVERS);
      }
      return size;
    });
    // A tool also has the path in its name, and the path is the same for each of its operations
    if (operations.length > 1) repeat((operations.length - 1) * textSize(path), 1, 0);
  }
}
