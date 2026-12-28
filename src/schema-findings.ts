/**
 * What is wrong in the schemas a document's tools are made from, and what a
 * tool cannot say of them (a schema that contains itself), each with where the
 * document wrote it.
 *
 * `toJsonSchema` reads a broken schema as well as it can (`null` as `{}`, a
 * keyword with a wrong value not at all), so one mistake does not cost a tool.
 * It cannot say so: it runs once per tool
 * and knows no place in the document. This walk does, once per document: it
 * goes through the schemas of the operations, follows their local references,
 * and reads each schema once however many operations share it. The Validator
 * reports the findings, and so does generation with `validate: false`.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import {
  detectSpecVersion,
  describeValue,
  getSpecProfile,
  isSpecObject,
  listOperations,
  ownProperty,
  resolveOperationLayout,
  type SpecDiagnostic,
} from 'openapi-spec';
import {
  DIAGNOSTIC_CODES,
  SCHEMA_LIST_KEYWORDS,
  SCHEMA_MAP_KEYWORDS,
  SCHEMA_SINGLE_KEYWORDS,
  isReferenceObject,
  type DiagnosticCode,
  type ReferenceObject,
} from './types';
import { readParameterContent, refusesBody, requestBodyMediaType } from './parameter-resolver';
import { readStatusKey, responseMediaType } from './response-builder';
import { localReadings, referenceFollower } from './base-uri';
import { PointerTargets, throughReferences, type Route } from './pointer-targets';
import { isExtensionKey, writtenDocument, type WrittenDocument } from './reference-sites';
import { RepeatedEntries } from './repeated-entries';
import { hasRule, readKeywords } from './schema-keywords';
import { recursiveSchemas, type SchemaNode } from './schema-recursion';
import { at, pointerOf, rootPlace, type Place } from './places';
import { schemaTargets } from './schema-resources';

/**
 * How many levels deep a place can be. A tool keeps 10 levels of a schema
 * unless told otherwise, and a document nested a million levels deep would
 * give every finding a pointer of megabytes.
 */
const MAX_PLACE_DEPTH = 1_000;

/**
 * The most findings that are listed. One frequent mistake (`required: true` on
 * every property) must not fill the list of a generator (`MAX_DIAGNOSTICS`),
 * which keeps no place for what is found later: that a tool could not be made.
 */
const MAX_SCHEMA_FINDINGS = 100;

/** The longest pointer a message quotes */
const MAX_POINTER_LENGTH = 256;

/** The dialects of JSON Schema in which `items` can be a list: all before 2020-12 */
const TUPLE_DIALECT = /^https?:\/\/json-schema\.org\/(?:draft-\d\d|draft\/2019-09)\//;

/** Keywords whose value is a map of subschemas, by name */
const MAP_KEYWORDS: ReadonlySet<string> = new Set(['properties', ...SCHEMA_MAP_KEYWORDS]);
const LIST_KEYWORDS: ReadonlySet<string> = new Set(SCHEMA_LIST_KEYWORDS);
/** Keywords holding one subschema, where a value that is no schema reads as `{}` */
const OPEN_KEYWORDS: ReadonlySet<string> = new Set(['items', 'additionalProperties']);
/** The other keywords holding one subschema: they are left out when it is no schema (`readKeywords`) */
const SINGLE_KEYWORDS: ReadonlySet<string> = new Set(['not', ...SCHEMA_SINGLE_KEYWORDS]);
/** All that hold schemas */
const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  ...MAP_KEYWORDS,
  ...LIST_KEYWORDS,
  ...OPEN_KEYWORDS,
  ...SINGLE_KEYWORDS,
]);
/** The Schema Object keywords of a Swagger 2.0 parameter that is no body: all others it has are its own (`required`) */
const SIMPLE_KEYWORDS = [
  ...['type', 'format', 'items', 'default', 'maximum', 'exclusiveMaximum', 'minimum', 'exclusiveMinimum', 'maxLength'],
  ...['minLength', 'pattern', 'maxItems', 'minItems', 'uniqueItems', 'enum', 'multipleOf'],
];

/** The keywords of a `$ref` object that only describe: none of them limits a value (`wrapReferenceSiblings`) */
const DESCRIPTIVE_SIBLINGS: ReadonlySet<string> = new Set(['$ref', 'summary', 'description', 'title', '$comment']);

/** The fields of a parameter that say how its value is written (OpenAPI 3.x) */
const SERIALIZATION_FIELDS = { style: 'a string', explode: 'a boolean', allowReserved: 'a boolean' };

const ANY_VALUE = 'any value is accepted';

/** A Swagger 2.0 parameter that is no body, as the schema its keywords make */
function simpleSchema(parameter: Place): Place {
  const keywords = SIMPLE_KEYWORDS.map((keyword) => [keyword, ownProperty(parameter.value, keyword)]);
  return { ...parameter, value: Object.fromEntries(keywords.filter(([, value]) => value !== undefined)) };
}

/** The keys of a map of the document; none when it is not one */
function keysOf(place: Place): string[] {
  return isSpecObject(place.value) ? Object.keys(place.value) : [];
}

/**
 * The findings of `document`, each once, in the order of the operations: the
 * first `MAX_SCHEMA_FINDINGS`, and then one that says how many more there are.
 * After those of the schemas, and counted apart, come the fields of a parameter
 * or a response that have a wrong type, and then one `info` for each schema that
 * contains itself, as nothing is wrong with that.
 *
 * A dereferenced document is read as it was written, when that is known
 * (`writtenDocument`): a component used by a hundred operations then has one
 * place, `/components/schemas/<name>`, and `validate()` and
 * `getDiagnostics()` name the same one.
 */
export function schemaFindings(document: object): SpecDiagnostic[] {
  return new SchemaWalk(writtenDocument(document) ?? { document, follow: referenceFollower() }).run();
}

/** The findings of the `inputs` of an Arazzo document's workflows, which `fromArazzo` converts like a schema of OpenAPI */
export function workflowInputFindings(document: object): SpecDiagnostic[] {
  return new SchemaWalk({ document, follow: referenceFollower() }).runWorkflows();
}

/** What is found of one kind: the first `MAX_SCHEMA_FINDINGS`, and how many more there are */
interface Findings {
  readonly listed: SpecDiagnostic[];
  omitted: number;
}

/** What an object is read as. An object can be read as two of them, when a YAML alias puts it in both places */
type Role =
  | ('path item' | 'parameters' | 'parameter' | 'parameter content' | 'body' | 'body of GET or HEAD')
  | ('responses' | 'response' | 'response content' | 'media type' | 'schema');

/**
 * Everything a document can use in several places is read once in each `Role`:
 * a document of N operations sharing one part of size N would else cost N * N.
 */
class SchemaWalk {
  private readonly mistakes: Findings = { listed: [], omitted: 0 };
  /** The fields of a wrong type, apart: many responses can have the same mistake, and none of it hides one of a schema */
  private readonly fields: Findings = { listed: [], omitted: 0 };
  /** What was found, by the object that holds it: a value that is no object, and so cannot be remembered, is still reported once */
  private readonly reported = new Map<unknown, Set<string>>();
  private readonly root: Place;
  private readonly swagger: boolean;
  /** Whether the keywords beside a schema's `$ref` apply too (OpenAPI 3.1 and later) */
  private readonly siblings: boolean;
  /** Whether the document says that its schemas are of a `TUPLE_DIALECT` */
  private readonly tuples: boolean;
  /** The objects read, by what they were read as */
  private readonly seen = new Map<Role, Set<object>>();
  /** Where each Reference Object leads in the end */
  private readonly ends = new Map<object, Place>();
  /** What the references to values repeat */
  private readonly repeated = new RepeatedEntries();
  /** Where the references lead that are read by a name of a schema */
  private readonly targets: ReadonlyMap<object, Place>;
  /** Where every reference leads. A pointer goes through another one only where dereferencing has it do so. */
  private readonly pointers: PointerTargets;
  /** The schemas still to read, as they are found */
  private pending: Place[] = [];
  /** The schemas read that hold or refer to others, in the order read */
  private readonly inner = new Map<object, SchemaNode>();
  /** The schemas a parameter, a body, a response or a stream has: where a tool's schema begins */
  private readonly starts = new Set<unknown>();

  constructor(private readonly written: WrittenDocument) {
    const { document, follow } = written;
    this.root = rootPlace(document);
    const version = detectSpecVersion(document);
    this.swagger = version.family === '2.0';
    this.siblings = getSpecProfile(version.family)?.schemaReferenceSiblings === true;
    const dialect = ownProperty(document, 'jsonSchemaDialect');
    this.tuples = this.siblings && typeof dialect === 'string' && TUPLE_DIALECT.test(dialect);
    const through = written.keepsReferences ? () => undefined : throughReferences();
    this.targets = this.siblings ? schemaTargets(document, follow, through) : new Map();
    this.pointers = new PointerTargets((reference) => this.routesOf(reference as ReferenceObject), through);
  }

  run(): SpecDiagnostic[] {
    const layout = resolveOperationLayout(detectSpecVersion(this.root.value));
    const paths = this.child(this.root, 'paths');
    for (const path of keysOf(paths)) {
      if (isExtensionKey(path)) continue;
      const item = this.child(paths, path);
      if (isReferenceObject(item.value) || !this.first(item.value, 'path item')) continue;
      const { operations } = listOperations(item.value, { layout });
      if (operations.length > 0) this.readParameters(item);
      for (const { method, source } of operations) {
        const operation = this.child(source === 'fixed' ? item : this.child(item, 'additionalOperations'), method);
        this.readParameters(operation);
        this.readRequestBody(this.child(operation, 'requestBody'), method);
        this.readResponses(this.child(operation, 'responses'));
      }
      this.readPending();
    }
    return this.listed();
  }

  runWorkflows(): SpecDiagnostic[] {
    const workflows = this.child(this.root, 'workflows');
    for (const index of Object.keys(workflows.value as object)) {
      this.pending.push(at(this.child(workflows, index), 'inputs'));
      this.readPending();
    }
    return this.listed();
  }

  private listed(): SpecDiagnostic[] {
    const { mistakes, fields } = this;
    const omittedOf = ({ omitted }: Findings, more: string): SpecDiagnostic[] => {
      const message = `${more}; only the first ${MAX_SCHEMA_FINDINGS} are listed`;
      return omitted > 0 ? [{ severity: 'warning', code: DIAGNOSTIC_CODES.DIAGNOSTICS_TRUNCATED, message }] : [];
    };
    const mistake = mistakes.omitted === 1 ? 'mistake' : 'mistakes';
    const field = fields.omitted === 1 ? 'field has' : 'fields have';
    return [
      ...mistakes.listed,
      ...omittedOf(mistakes, `The schemas hold ${mistakes.omitted} more ${mistake}`),
      ...fields.listed,
      ...omittedOf(fields, `${fields.omitted} more ${field} a wrong type`),
      ...this.recursion(),
    ];
  }

  /** One `RECURSIVE_SCHEMA` info for each schema that contains itself, at its own place: the document is correct */
  private recursion(): SpecDiagnostic[] {
    const findings: SpecDiagnostic[] = [];
    const recursive = recursiveSchemas(this.inner, this.starts);
    for (const schema of recursive.slice(0, MAX_SCHEMA_FINDINGS)) {
      const again = describeValue(pointerOf(schema.again()), MAX_POINTER_LENGTH);
      findings.push({
        severity: 'info',
        code: DIAGNOSTIC_CODES.RECURSIVE_SCHEMA,
        message: `The schema contains itself (at ${again}); a tool describes it once, and accepts any value where it comes again`,
        path: pointerOf(schema.place),
      });
    }
    const more = recursive.length - MAX_SCHEMA_FINDINGS;
    if (more > 0) {
      const what = more === 1 ? 'schema contains itself' : 'schemas contain themselves';
      const message = `${more} more ${what}; only the first ${MAX_SCHEMA_FINDINGS} are listed`;
      findings.push({ severity: 'info', code: DIAGNOSTIC_CODES.DIAGNOSTICS_TRUNCATED, message });
    }
    return findings;
  }

  /** `place[key]`, or what it refers to in this document. A reference that leads to nothing is reported if `isRead`. */
  private child(place: Place, key: string | number, isRead = true): Place {
    let found = at(place, key);
    const passed: object[] = [];
    while (isReferenceObject(found.value)) {
      const known = this.ends.get(found.value);
      const next = known ?? this.target(found.value);
      if (next === undefined) break;
      // Without dereferencing, generation reports it itself, and what it costs the tool
      if (next.value === undefined && isRead && !this.written.keepsReferences)
        this.reportNothing(found, 'it is read as an empty object');
      passed.push(found.value);
      // One that leads back here stays a reference
      this.ends.set(found.value, known ?? found);
      found = next;
      if (known !== undefined) break;
    }
    for (const reference of passed) this.ends.set(reference, found);
    return found;
  }

  /**
   * The keywords of the schema at `place` whose value is a `$ref` to it (`enum: { $ref }`): the tool has what that
   * leads to. A `$ref` to a schema, where the keyword holds one, is not among them: it is read as a schema. Once they
   * repeat so much that no tool is made of the document, a value is left out.
   */
  private referredValues(place: Place, schema: Record<string, unknown>): ReadonlyMap<string, Place> {
    const values = new Map<string, Place>();
    if (this.written.keepsReferences) return values;
    for (const keyword of Object.keys(schema)) {
      if (!isReferenceObject(schema[keyword]) || !hasRule(keyword)) continue;
      const holdsSchema = OPEN_KEYWORDS.has(keyword) || SINGLE_KEYWORDS.has(keyword);
      const found = this.child(place, keyword, !holdsSchema);
      const isSchema = found.value === undefined || typeof found.value === 'boolean' || isSpecObject(found.value);
      if (holdsSchema && isSchema) continue;
      values.set(keyword, this.repeated.add(found.value) ? found : { ...found, value: undefined });
    }
    return values;
  }

  /**
   * The place in this document that `reference` leads to; one without a value when there is nothing, and none when it
   * names another document
   */
  private target(reference: ReferenceObject): Place | undefined {
    const place = this.pointers.of(reference);
    return place.value === undefined && this.routesOf(reference).length === 0 ? undefined : place;
  }

  /** The ways to read `reference` in this document; none when it names another one */
  private routesOf(reference: ReferenceObject): Route[] {
    const named = this.targets.get(reference);
    if (named !== undefined) return [{ from: named, tokens: [] }];
    const { $ref: ref } = reference;
    const { follow, keepsReferences } = this.written;
    const isLocal = ref.startsWith('#');
    if (isLocal && !keepsReferences) {
      return localReadings(this.root.value, ref).map((tokens) => ({ from: this.root, tokens }));
    }
    // A `#name` that no schema has is a key the document does not have either
    const tokens = follow(ref, this.root.value) ?? (isLocal ? [ref] : undefined);
    return tokens === undefined ? [] : [{ from: this.root, tokens }];
  }

  /** Whether `value` is an object, read as `role` for the first time */
  private first(value: unknown, role: Role): value is Record<string, unknown> {
    return isSpecObject(value) && this.once(value, role);
  }

  private once(value: object, role: Role): boolean {
    let seen = this.seen.get(role);
    if (seen === undefined) this.seen.set(role, (seen = new Set()));
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  }

  private report(
    place: Place,
    message: string,
    code: DiagnosticCode = DIAGNOSTIC_CODES.INVALID_SCHEMA,
    among = this.mistakes,
  ): void {
    const holder = place.within?.value;
    const reported = this.reported.get(holder) ?? new Set();
    const text = `${place.key} ${message}`;
    if (reported.has(text)) return;
    this.reported.set(holder, reported.add(text));
    if (among.listed.length >= MAX_SCHEMA_FINDINGS) among.omitted++;
    else among.listed.push({ severity: 'warning', code, message, path: pointerOf(place) });
  }

  private readParameters(owner: Place): void {
    const list = this.child(owner, 'parameters');
    if (!Array.isArray(list.value) || !this.once(list.value, 'parameters')) return;
    for (let index = 0; index < list.value.length; index++) {
      const parameter = this.child(list, index);
      if (!this.first(parameter.value, 'parameter')) continue;
      const schema = at(parameter, 'schema');
      if (this.swagger) {
        this.pending.push(parameter.value['in'] === 'body' ? schema : simpleSchema(parameter));
        continue;
      }
      for (const [field, type] of Object.entries(SERIALIZATION_FIELDS)) {
        const found = this.child(parameter, field, false);
        // Any other value is passed on as it is
        if (found.value !== null && typeof found.value === 'object') this.reportField(found, field, type);
      }
      // As `ParameterResolver` reads it: `content` when there is no schema, and always for a querystring
      const content = this.child(parameter, 'content');
      const absent = schema.value === undefined || (schema.value === null && (content.value ?? null) !== null);
      if (parameter.value['in'] !== 'querystring' && !absent) this.pending.push(schema);
      else if (this.first(content.value, 'parameter content')) {
        const read = readParameterContent({ content: content.value });
        if (read.kind === 'media') this.readMediaTypes(content, read.mediaType);
      }
    }
  }

  private readRequestBody(body: Place, method: string): void {
    const content = this.child(body, 'content');
    // Those two methods read a media type chosen in another way (`requestBodyMediaType`)
    if (this.first(content.value, refusesBody(method) ? 'body of GET or HEAD' : 'body')) {
      this.readMediaTypes(content, requestBodyMediaType(method, this.resolved(content)));
    }
  }

  private readResponses(responses: Place): void {
    if (!this.first(responses.value, 'responses')) return;
    for (const status of keysOf(responses)) {
      if (status !== 'default' && readStatusKey(status) === undefined) continue;
      const response = this.child(responses, status);
      if (!this.first(response.value, 'response')) continue;
      this.readDescription(this.child(response, 'description'));
      if (this.swagger) {
        const schema = at(response, 'schema');
        // The conversion to OpenAPI 3.0 leaves this one out, and so the output is the one of an empty response
        if (schema.value === null) this.reportValue(schema, 'the response is read as one without a body');
        else this.pending.push(schema);
        continue;
      }
      const content = this.child(response, 'content');
      if (!this.first(content.value, 'response content')) continue;
      this.readMediaTypes(content, responseMediaType(this.resolved(content)));
      // The stream has a media type of its own (`ResponseBuilder.buildStream`)
      const streams = keysOf(content).map((mediaType) => at(this.child(content, mediaType), 'itemSchema'));
      const stream = streams.find(({ value }) => typeof value === 'boolean' || isSpecObject(value));
      if (stream) this.pending.push(stream);
    }
  }

  /** The text the output schema of a tool has when its own says nothing: `null` is an empty one in YAML */
  private readDescription(place: Place): void {
    const { value } = place;
    if ((value ?? undefined) === undefined || typeof value === 'string') return;
    this.reportField(place, 'description', 'a string');
  }

  private reportField(place: Place, field: string, type: string): void {
    const message = `${field} must be ${type}, found ${describeValue(place.value)}; it is read as absent`;
    this.report(place, message, DIAGNOSTIC_CODES.INVALID_FIELD_TYPE, this.fields);
  }

  /** A `content` map with the media types it refers to in place, as generation reads it */
  private resolved(content: Place): Record<string, unknown> {
    return Object.fromEntries(keysOf(content).map((mediaType) => [mediaType, this.child(content, mediaType).value]));
  }

  /** The schema of the media type generation reads, and a `null` one of any other, which is why that is read */
  private readMediaTypes(content: Place, selected: string | undefined): void {
    for (const mediaType of keysOf(content)) {
      const media = this.child(content, mediaType);
      const schema = at(media, 'schema');
      if (mediaType !== selected && schema.value !== null) continue;
      // Only an object remembers that it was read: here the Media Type Object does it for its schema
      if (!isSpecObject(schema.value) && !this.first(media.value, 'media type')) continue;
      if (schema.value === null) this.reportValue(schema, 'the media type is read as one without a schema');
      else this.pending.push(schema);
    }
  }

  /** Reads the schemas found, and those they hold, level by level: the shortest way to each is its place */
  private readPending(): void {
    for (const { value } of this.pending) this.starts.add(value);
    for (const place of this.pending) {
      const { value } = place;
      if (value === undefined || typeof value === 'boolean') continue;
      if (!isSpecObject(value)) this.reportValue(place, ANY_VALUE);
      else if (this.first(value, 'schema') && place.depth < MAX_PLACE_DEPTH) {
        const found = this.pending.length;
        this.readSchema(place, value);
        // A reference that stays in the tool as written ends the way there
        const stays = isReferenceObject(value) && this.written.keepsReferences;
        if (this.pending.length > found && !stays) this.inner.set(value, { place, leads: this.pending.slice(found) });
      }
    }
    this.pending = [];
  }

  /** `place` holds something that is no schema, and what is made of it */
  private reportValue(place: Place, consequence: string): void {
    this.report(place, `A schema must be an object or a boolean, found ${describeValue(place.value)}; ${consequence}`);
  }

  /** The reference at `place` leads to nothing in its document, and what is made of it */
  private reportNothing(place: Place, consequence: string): void {
    const { $ref } = place.value as ReferenceObject;
    this.report(
      place,
      `The $ref ${describeValue($ref)} leads to nothing in the document; ${consequence}`,
      DIAGNOSTIC_CODES.UNRESOLVED_REFERENCE,
    );
  }

  private readSchema(place: Place, schema: Record<string, unknown>): void {
    const keywords = Object.keys(schema);
    if (isReferenceObject(schema)) {
      const target = this.target(schema);
      if (target !== undefined && target.value === undefined) {
        this.reportNothing(place, this.written.keepsReferences ? 'the tool keeps it as written' : ANY_VALUE);
      } else if (target !== undefined) this.pending.push(target);
      if (!this.siblings || keywords.every((key) => DESCRIPTIVE_SIBLINGS.has(key))) return;
    }
    const referred = this.referredValues(place, schema);
    const valueOf = (keyword: string): Place => referred.get(keyword) ?? at(place, keyword);
    const read =
      referred.size === 0 ? schema : Object.fromEntries(keywords.map((keyword) => [keyword, valueOf(keyword).value]));
    for (const { path, message } of readKeywords(read, this.tuples)?.problems ?? []) {
      const [keyword, ...inValue] = path;
      // The Swagger 2.0 conversion leaves a list of `items` out, and says so (`SWAGGER_NOT_CONVERTED`)
      if (this.swagger && keyword === 'items') continue;
      this.report(inValue.length === 0 ? at(place, keyword) : inValue.reduce(at, valueOf(keyword)), message);
    }
    for (const keyword of keywords) if (SCHEMA_KEYWORDS.has(keyword)) this.readKeyword(keyword, valueOf(keyword));
  }

  /** Has the schemas read that are in `place`, the value of `keyword` */
  private readKeyword(keyword: string, place: Place): void {
    const { value } = place;
    if (MAP_KEYWORDS.has(keyword)) {
      for (const name of keysOf(place)) {
        const member = at(place, name);
        // A list there names properties
        if (keyword !== 'dependencies' || !Array.isArray(member.value)) this.pending.push(member);
      }
    } else if (LIST_KEYWORDS.has(keyword) || (keyword === 'items' && Array.isArray(value))) {
      if (!Array.isArray(value) || (this.swagger && keyword === 'items')) return;
      value.forEach((_, index) => this.pending.push(at(place, index)));
    } else if (OPEN_KEYWORDS.has(keyword) || isSpecObject(value)) {
      this.pending.push(place);
    }
  }
}
