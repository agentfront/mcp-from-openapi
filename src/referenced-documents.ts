/**
 * The documents that the references of an API lead to.
 *
 * Every `$ref` to another document is read, also one in a document that was
 * read for another, before any is replaced. A `$ref` is relative to the
 * document it stands in, or to the nearest `$id` above it in a document that
 * uses those (`scopesIds`). What an `$id` names has that name for the
 * references of its own document only: the address of another document always
 * leads to that document, whatever order they are read in.
 *
 * How a document is fetched, and whether it may be, is up to the caller.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { MAX_HOST_NAME, fragmentPointerTokens, namesLongHost, scopesIds } from './base-uri';
import { MAX_REPEATED_VALUES } from './json-copy';
import { at, rootPlace, type Place } from './places';
import { ReferenceLimitError } from './reference-limits';
import { currentDirectory, isWindows } from './runtime';
import { parseYamlText, type YamlTotals } from './yaml-document';

/** What a document is read for */
export interface DocumentRequest {
  /** Its address, without fragment; a local path when it has no `<scheme>://` */
  readonly url: string;
  /** The `$ref` as written, without fragment */
  readonly reference: string;
  /** What `reference` was resolved against, without fragment */
  readonly baseUrl: string;
  /** Whether the `$ref` is in the entry document */
  readonly isInEntry: boolean;
  /** The keys that lead to the `$ref` in its document */
  readonly keys: () => readonly string[];
}

/** Reads a document: the text or the bytes of it */
export type DocumentReader = (request: DocumentRequest) => Promise<string | Uint8Array>;

/** A document that cannot be parsed */
export class InvalidDocumentError extends Error {}

/** A `$ref` that leads to nothing */
export class MissingTargetError extends Error {}

/** A document that a reference leads to, or stands in */
interface ReadDocument {
  readonly address: string;
  /** How many were there before it */
  readonly number: number;
  /** Whether it came over the network: its references to local files are refused */
  readonly isRemote: boolean;
  /** `undefined` while it is not read */
  value?: unknown;
  /** Its schemas with an `$id`, by the address that gives them */
  readonly schemas: Map<string, Container>;
}

/** What the references in a part of a document are relative to */
interface Scope {
  readonly base: string;
  readonly document: ReadDocument;
}

/** Where a reference leads: the keys `tokens`, from `value` */
export interface Route {
  readonly value: unknown;
  readonly tokens: readonly string[];
  /** The fragment they were read from, for a message */
  readonly fragment: string;
  /** Where that is: its address, behind that of the document and a space when an `$id` in the document names it */
  readonly address: string;
}

/** Characters of an address, which can grow with every `$id` above it. Real ones have a few hundred */
const MAX_ADDRESS = 14_000;

/**
 * Characters of all addresses that are resolved, beside `ADDRESSES_PER_CHARACTER` for each of the documents: resolving
 * takes time for all of an address, and a document can have many in a long `$id`.
 */
const MAX_RESOLVED = 50_000_000;
const ADDRESSES_PER_CHARACTER = 50;

/** Stands for the host of a local path: no host has this name (RFC 6761) */
const NO_HOST = 'local-path.invalid';

export type Container = Record<string, unknown>;

/** Whether `value` is an object or a list, and not the bytes of a file that is no document */
export const isContainer = (value: unknown): value is Container =>
  value !== null && typeof value === 'object' && !ArrayBuffer.isView(value);

/** `fragment` as an error shows it */
const decoded = (fragment: string): string => {
  if (!fragment.includes('%')) return fragment;
  try {
    return decodeURI(fragment);
  } catch {
    return fragment;
  }
};

const withoutFragment = (address: string): string => address.split('#', 1)[0];

/** A path with the separators of Windows, which are no part of a query or a fragment */
const withSlashes = (address: string): string => {
  if (!address.includes('\\')) return address;
  const end = address.search(/[?#]/);
  const path = end === -1 ? address : address.slice(0, end);
  return path.replace(/\\/g, '/') + address.slice(path.length);
};

/** `reference` resolved against `base`: a URL, or a path when both are */
export function resolveAddress(base: string, reference: string): string {
  const from = new URL(withSlashes(withoutFragment(base)), `https://${NO_HOST}`);
  const resolved = new URL(withSlashes(reference), from);
  // The URL parser drops them, and the name of a file or a key can end with some
  const spaces = reference.slice(reference.trimEnd().length);
  if (resolved.hostname !== NO_HOST) return resolved.href + spaces;
  return resolved.pathname + resolved.search + resolved.hash + spaces;
}

/** A local path as an address, with every character escaped that is no part of a path there */
const addressOfPath = (path: string): string => {
  const slashed = isWindows() ? path.replace(/\\/g, '/') : path;
  return encodeURI(slashed).replace(/\?/g, '%3F').replace(/#/g, '%23');
};

/** The address of the document that is dereferenced: a URL, or the local path `root`, or the working directory */
export function entryAddress(root = ''): string {
  if (/^\w{2,}:\/\//.test(root)) return resolveAddress('', root);
  const directory = addressOfPath(currentDirectory()).replace(/\/$/, '');
  return resolveAddress(`${directory}/`, addressOfPath(root));
}

const isRemote = (address: string): boolean => /^https?:\/\//i.test(address);

/** Whether `address` is read as a local file: it has no `<scheme>://`, or that of a file */
const isLocal = (address: string): boolean => /^(?!\w{2,}:\/\/)|^file:/i.test(address);

/** The keys that lead to `place` from the root of its document */
const keysTo = (place: Place): string[] => {
  const keys: string[] = [];
  for (let from = place; from.within !== null; from = from.within) keys.push(from.key);
  return keys.reverse();
};

/** The kind of a file by the end of its name: a query says nothing about that, but for a text or an image */
const extensionOf = (address: string): string => {
  const [path] = address.split('?', 1);
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot).toLowerCase();
};
const TEXT_FILE = /\.(txt|htm|html|md|xml|js|min|map|css|scss|less|svg)(?:\?.*)?$/i;
const IMAGE_FILE = /\.(jpeg|jpg|gif|png|bmp|ico)(?:\?.*)?$/i;

/** Whether the ids of a schema are called `id`, as in JSON Schema draft-04, which holds for all that is in it */
function hasLegacyIds(node: Container, above: boolean): boolean {
  const { $schema: schema, openapi } = node;
  if (typeof schema === 'string') {
    if (schema.includes('draft-04/')) return true;
    if (/draft-0[67]\/|draft\/2019-09\/|draft\/2020-12\/|oas\/3\.1\//.test(schema)) return false;
  }
  return typeof openapi === 'string' && /^3\.1(?:\.|$)/.test(openapi) ? false : above;
}

export class ReferencedDocuments {
  private readonly documents = new Map<string, ReadDocument>();
  /** The scope of each `$ref` object */
  private readonly scopes = new Map<object, Scope>();
  /** The documents that are asked for, in the order of the references to them */
  private readonly requests: { readonly document: ReadDocument; readonly content: Promise<string | Uint8Array> }[] = [];
  private readonly yaml: YamlTotals = { values: 0, tokens: 0 };
  private resolved = 0;
  private characters = 0;

  /**
   * `read` reads another document, and nothing does without it: a `$ref` to one stays as it is. `visit` sees each
   * document that is read before anything is done with it.
   */
  constructor(
    private readonly read: DocumentReader | undefined,
    private readonly visit: (document: unknown) => void,
  ) {}

  /**
   * Reads every document that `root`, which is at `address`, needs. The first of them that fails counts. `isFromNetwork`
   * says of a `root` whose own address cannot be used that it came over the network.
   */
  async load(root: object, address: string, isFromNetwork = false): Promise<void> {
    const entry = this.add(address, isFromNetwork || isRemote(address));
    entry.value = root;
    this.crawl(entry, true);
    // The list grows while it is read
    for (const { document, content } of this.requests) {
      const text = await content;
      this.characters += text.length;
      document.value = this.parse(text, document.address);
      this.visit(document.value);
      this.crawl(document, false);
    }
  }

  /** Whether `value` is a `$ref` that is replaced: one that names an anchor is not, nor one to what is not read */
  isFollowed(value: unknown): value is Container {
    const ref = isContainer(value) ? value['$ref'] : undefined;
    if (typeof ref !== 'string' || ref === '') return false;
    return ref.startsWith('#') ? /^#(?:$|\/|%2f)/i.test(ref) : this.read !== undefined;
  }

  /** The way that the `$ref` object `reference` says */
  routeOf(reference: Container): Route {
    const { base, document } = this.scopes.get(reference) as Scope;
    const address = this.resolve(base, reference['$ref'] as string);
    const source = withoutFragment(address);
    const schema = document.schemas.get(source);
    const value = schema ?? (this.documents.get(source) as ReadDocument).value;
    const fragment = address.slice(source.length + 1);
    const tokens = fragmentPointerTokens(fragment);
    if (tokens === undefined) {
      throw new MissingTargetError(`Invalid $ref pointer "${decoded(fragment)}". Pointers must begin with "#/"`);
    }
    // The number of the document, not its address: a `Map` finds a key of over 16,383 characters by comparing it with others
    const place = schema === undefined ? address : `#${document.number} ${address}`;
    return { value, tokens, fragment: decoded(fragment), address: place };
  }

  /** Has the `$ref` of `copy`, if it holds one, lead where that of `original` does */
  copied(copy: object, original: object): void {
    const scope = this.scopes.get(original);
    if (scope !== undefined) this.scopes.set(copy, scope);
  }

  private add(address: string, isFromNetwork: boolean): ReadDocument {
    const document: ReadDocument = { address, number: this.documents.size, isRemote: isFromNetwork, schemas: new Map() };
    this.documents.set(address, document);
    return document;
  }

  private resolve(base: string, reference: string): string {
    // Most of them, which name a place in the same document
    if (/^#[!-~]*$/.test(reference)) return withoutFragment(base) + reference;
    this.resolved += base.length + reference.length;
    if (this.resolved > MAX_RESOLVED + this.characters * ADDRESSES_PER_CHARACTER) {
      throw new ReferenceLimitError('the addresses of its references and `$id`s are too long together');
    }
    if (this.read !== undefined && namesLongHost(reference)) {
      throw new ReferenceLimitError(`a $ref or $id names a host of more than ${MAX_HOST_NAME} characters`);
    }
    const address = resolveAddress(base, reference);
    if (withoutFragment(address).length > MAX_ADDRESS) {
      throw new ReferenceLimitError(`a $ref or $id has an address of more than ${MAX_ADDRESS} characters`);
    }
    return address;
  }

  /** Finds the references and the names in a document, and asks for the documents that are not read yet */
  private crawl(document: ReadDocument, isInEntry: boolean): void {
    if (!isContainer(document.value)) return;
    const hasIds = scopesIds(document.value);
    const others: { place: Place; base: string }[] = [];
    const seen = new Set<unknown>();
    const scope: Scope = { base: document.address, document };
    const root = { place: rootPlace(document.value), scope, legacy: false };
    const visits = [root];
    for (let next = visits.pop(); next !== undefined; next = visits.pop()) {
      const { place } = next;
      const node = place.value;
      if (!isContainer(node) || seen.has(node)) continue;
      seen.add(node);
      let { scope, legacy } = next;
      if (hasIds) {
        legacy = hasLegacyIds(node, legacy);
        const id = legacy ? node['id'] : node['$id'];
        if (typeof id === 'string' && id !== '') {
          scope = { base: this.resolve(scope.base, id), document };
          this.name(node, scope);
        }
      }
      if (typeof node['$ref'] === 'string') {
        this.scopes.set(node, scope);
        if (this.isFollowed(node) && !node['$ref'].startsWith('#')) others.push({ place, base: scope.base });
      }
      const keys = Object.keys(node);
      for (let index = keys.length - 1; index >= 0; index--) {
        visits.push({ place: at(place, keys[index]), scope, legacy });
      }
    }
    for (const { place, base } of others) this.request(place, base, document, isInEntry);
  }

  /** Remembers the first schema of a document that has the address of its scope, unless that is the document itself */
  private name(schema: Container, { base, document }: Scope): void {
    const name = withoutFragment(base);
    if (name !== document.address && !document.schemas.has(name)) document.schemas.set(name, schema);
  }

  /** Asks for the document that the `$ref` object at `place` in `document` leads to, once */
  private request(place: Place, base: string, document: ReadDocument, isInEntry: boolean): void {
    const ref = (place.value as Container)['$ref'] as string;
    // All of it, as a space at the end of the name is read otherwise than one before a `#`
    const address = withoutFragment(this.resolve(base, ref));
    if (document.schemas.has(address)) return;
    if (document.isRemote && isLocal(address)) {
      const from = isRemote(document.address) ? `remote schema "${document.address}"` : 'a remote schema';
      throw new Error(`Cannot resolve local file "${address}" from ${from}`);
    }
    if (this.documents.has(address)) return;
    const baseUrl = withoutFragment(base);
    const reference = withoutFragment(ref);
    const request = { url: address, reference, baseUrl, isInEntry, keys: () => keysTo(place) };
    const content = (this.read as DocumentReader)(request);
    this.requests.push({ document: this.add(address, isRemote(address)), content });
  }

  /** What a file holds: a document, or its text or bytes when its name says that it is none */
  private parse(content: string | Uint8Array, address: string): unknown {
    const isText = TEXT_FILE.test(address);
    if (typeof content !== 'string' && !isText && IMAGE_FILE.test(address)) return content;
    const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
    const extension = extensionOf(address);
    const isDocument = ['.json', '.yaml', '.yml'].includes(extension);
    if (isText && !isDocument) return text;
    if (text.trim() === '') return undefined;
    if (extension === '.json' || !isDocument) {
      try {
        return JSON.parse(text.replace(/^\ufeff/, ''));
      } catch {
        // JSON is YAML too, and a file with another name can be either
      }
    }
    try {
      const document = parseYamlText(text, this.yaml, { schema: 'core', resolveKnownTags: true });
      if (this.yaml.values > MAX_REPEATED_VALUES) {
        const reason = `the merge keys of the YAML documents repeat more than ${MAX_REPEATED_VALUES} values`;
        throw new ReferenceLimitError(reason, false);
      }
      return document;
    } catch (error: unknown) {
      const { name, message } = error as Error;
      // A mistake of the text has an error of its own kind: any other says that a limit is passed
      if (/^(?:Parse)?Error$/.test(name)) throw new ReferenceLimitError(message, false);
      if (name !== 'YAMLParseError') throw error;
      // A file whose name says nothing
      if (!isDocument) return text;
      throw new InvalidDocumentError(`Error parsing ${address}: ${message}`);
    }
  }
}
