import { appendPointer, describeValue, isSpecObject, ownProperty, type SpecDiagnostic } from 'openapi-spec';
import { isExtensionKey } from './reference-sites';
import { readStatusKey } from './response-builder';
import { DIAGNOSTIC_CODES, type OperationObject } from './types';

/** The paths of a Paths Object with their path items: every entry but the specification extensions (`x-...`) */
export function pathEntries(paths: object | null | undefined): Array<[string, unknown]> {
  return Object.entries(paths ?? {}).filter(([path]) => !isExtensionKey(path));
}

/** The path item of `path` in a Paths Object, `undefined` when it has none (`pathEntries`) */
export function pathItemOf(paths: unknown, path: string): unknown {
  return isExtensionKey(path) ? undefined : ownProperty(paths, path);
}

/**
 * The `INVALID_FIELD_TYPE` warning for a field whose `value` is of another
 * type than the specification gives it. `rule` says what the field must be,
 * `reading` how the library reads it instead, `path` is its JSON Pointer.
 */
export function fieldTypeDiagnostic(
  rule: string,
  value: unknown,
  path: string,
  reading = 'it is read as absent',
): SpecDiagnostic {
  return {
    severity: 'warning',
    code: DIAGNOSTIC_CODES.INVALID_FIELD_TYPE,
    message: `${rule}, found ${describeValue(value)}; ${reading}`,
    path,
  };
}

/**
 * The warnings for those of `fields` of an operation that are not text:
 * `summary: 2024` is a number in YAML, an empty `summary:` is `null`.
 * `pointer` locates the operation.
 *
 * The validator gives them for `summary` and `description`, which no tool
 * needs, so the document still loads. Any other field of a wrong type is an
 * error there, and generation meets it only with `validate: false`.
 */
export function operationTextDiagnostics(
  operation: unknown,
  pointer: string,
  fields: readonly string[] = ['summary', 'description'],
): SpecDiagnostic[] {
  return fields.flatMap((field) => {
    const value = ownProperty(operation, field);
    if (value === undefined || typeof value === 'string') return [];
    return fieldTypeDiagnostic(`${field} must be a string`, value, appendPointer(pointer, field));
  });
}

/** Whether reading `value` as absent loses nothing the document says: it is falsy, or an empty map */
function holdsNothing(value: unknown): boolean {
  return !value || (isSpecObject(value) && Object.keys(value).length === 0);
}

/**
 * Why no tool can be made of an operation: its `parameters`, or those of its
 * path item (`owner`, located by `pointer`), are no list but hold something.
 * Read as absent they would make a tool that asks for less than the document
 * says.
 */
export function unreadableParameters(owner: unknown, pointer: string): SpecDiagnostic | undefined {
  const parameters = ownProperty(owner, 'parameters');
  if (Array.isArray(parameters) || holdsNothing(parameters)) return undefined;
  const path = appendPointer(pointer, 'parameters');
  return fieldTypeDiagnostic('parameters must be an array', parameters, path, 'the operation makes no tool');
}

/** The scopes a Security Requirement gives a scheme, and what is wrong when they are no list of texts */
interface Scopes {
  readonly scopes: string[];
  readonly problem?: { readonly rule: string; readonly found: unknown; readonly reading: string };
}

/**
 * The scopes a Security Requirement gives a scheme: a text is one scope
 * (`login: read`), and a value that names nothing is none, such as `null`, the
 * empty list of `- login:` in YAML, or `true`. `undefined` for anything else:
 * read as none, it would make a tool that asks for less than the document
 * says, so the operation makes no tool.
 *
 * In a list, a map names its keys (`- read: Read pets` in YAML), another list
 * its texts, and a number is its text. `of` names the scheme in a message.
 */
export function readScopes(value: unknown, of: string): Scopes | undefined {
  if (Array.isArray(value)) {
    if (value.every(isText)) return { scopes: value };
    const scopes = value.flatMap((entry) => {
      if (Array.isArray(entry)) return entry.filter(isText);
      return isSpecObject(entry) ? Object.keys(entry) : [scalarText(entry) ?? entry].filter(isText);
    });
    const found: unknown = value.find((entry) => !isText(entry));
    const reading = 'it is read as the scopes it names';
    return { scopes, problem: { rule: `Each scope of ${of} must be a string`, found, reading } };
  }
  // `null` is the empty list of `- key:` in YAML
  if (value === null) return { scopes: [] };
  const problem = { rule: `The scopes of ${of} must be an array`, found: value };
  if (holdsNothing(value) || value === true) return { scopes: [], problem: { ...problem, reading: 'it is read as none' } };
  return isText(value) ? { scopes: [value], problem: { ...problem, reading: 'it is read as one scope' } } : undefined;
}

/** The text of a number or a boolean, which YAML makes of `2024` and `true`; `undefined` for any other value */
export function scalarText(value: unknown): string | undefined {
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
}

/**
 * The names a tag that is no text, or `tags` that is no list, holds. A filter
 * that leaves out `internal` has to find it there. So of a text with commas
 * (`tags: internal, beta`) the parts count and the whole text, and of a map
 * every text and every key, except one that is `false`: `internal:` in YAML,
 * or a Tag Object (`{ name: internal }`). `dottedNaming()` takes the first, so
 * parts come before the whole, and texts before their keys.
 */
function tagNames(value: unknown): string[] {
  if (isText(value)) {
    const names = [...value.split(','), value].map((name) => name.trim());
    return [...new Set(names.filter((name) => name !== ''))];
  }
  let held: unknown[] = [scalarText(value) ?? value];
  if (Array.isArray(value)) held = value;
  else if (isSpecObject(value)) {
    held = Object.entries(value).flatMap(([key, member]) => (member === false ? [] : [member, key]));
  }
  return held.filter(isText);
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

/** `tags` as a list of texts, with a finding for each value that is something else; `null` is left as it is */
function readTags(tags: unknown, pointer: string, diagnostics: SpecDiagnostic[]): unknown {
  const read = (rule: string, value: unknown, path: string, names: string[]): string[] => {
    let reading = 'it is left out';
    if (names.length === 1) reading = `it is read as the tag ${describeValue(names[0])}`;
    if (names.length > 1) reading = `it is read as ${names.length} tags`;
    diagnostics.push(fieldTypeDiagnostic(rule, value, path, reading));
    return names;
  };
  if (tags === null) return tags;
  if (!Array.isArray(tags)) {
    return read('tags must be an array', tags, pointer, holdsNothing(tags) ? [] : tagNames(tags));
  }

  // One map that many references name is read once
  const seen = new Set<unknown>();
  return tags.flatMap((tag: unknown, index) => {
    if (typeof tag === 'string') return [tag];
    const names = seen.has(tag) ? [] : tagNames(tag);
    seen.add(tag);
    return read('A tag must be a string', tag, appendPointer(pointer, index), names);
  });
}

/**
 * `operation` as generation reads it, with a warning for each field of a
 * wrong type: filters, naming and the tool see the same operation, and none
 * of them meets a value of a type it does not expect.
 *
 * - `operationId`, `summary` and `description` that are not text are absent
 *   (a filter still finds the text of an `operationId`, see `scalarText`);
 * - `parameters` that is not a list is absent. The caller has asked
 *   `unreadableParameters` first where it makes a tool;
 * - `tags` that is not a list, and a tag that is not text, are the names they
 *   hold (`tagNames`);
 * - a response that is not an object has no content.
 *
 * `null` for a list, an empty `tags:` in YAML, is an empty list and no
 * finding. An operation without such a field is returned as it is.
 */
export function readOperationFields(
  operation: OperationObject,
  pointer: string,
): { operation: OperationObject; diagnostics: SpecDiagnostic[] } {
  const texts = ['operationId', 'summary', 'description'];
  const diagnostics = operationTextDiagnostics(operation, pointer, texts);
  const read: Record<string, unknown> = { ...operation };
  for (const field of texts) if (typeof read[field] !== 'string') delete read[field];

  const parameters = read['parameters'] ?? [];
  if (!Array.isArray(parameters)) {
    diagnostics.push(
      fieldTypeDiagnostic('parameters must be an array', parameters, appendPointer(pointer, 'parameters')),
    );
    delete read['parameters'];
  }

  if (read['tags'] !== undefined) {
    read['tags'] = readTags(read['tags'], appendPointer(pointer, 'tags'), diagnostics);
  }

  if (isSpecObject(read['responses'])) {
    const responses = { ...read['responses'] };
    for (const [key, response] of Object.entries(responses)) {
      // Any other key is not the response of a status
      if (isSpecObject(response) || readStatusKey(key) === undefined) continue;
      const path = appendPointer(pointer, 'responses', key);
      diagnostics.push(
        fieldTypeDiagnostic('A response must be an object', response, path, 'it is read as a response without content'),
      );
      responses[key] = {};
    }
    read['responses'] = responses;
  }

  return {
    operation: diagnostics.length > 0 ? (read as OperationObject) : operation,
    diagnostics,
  };
}
