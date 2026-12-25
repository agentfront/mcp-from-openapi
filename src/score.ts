import { isSpecObject, jsonPointer, ownProperty, wireMethod, type OperationEntry } from 'openapi-spec';
import type { GenerateOptions, McpOpenAPITool, ParameterMapper, ValidationErrorDetail } from './types';
import { isReferenceObject } from './types';
import { extractExtensionSettings } from './annotations';
import { listNames, schemaHasExample, type LintSeverity } from './lint';
import { classifyBodyMediaType } from './media-type';
import { analyzeParameters, isJsonMediaType, type ParameterSlot } from './parameter-resolver';
import { readStatusKey } from './response-builder';
import { TRUNCATION_NOTE } from './schema-builder';
import { findSchemaProblems, patternCheck, type PatternCheck } from './schema-problem';
import { estimateJsonTokens } from './token-report';
import { messageText, operationPointer } from './validator';

/**
 * What a check asks about a tool: can an agent find it (`discovery`), fill in
 * its `inputs`, understand its answer (`outputs`), and afford it (`size`)?
 */
export type ScoreCategory = 'discovery' | 'inputs' | 'outputs' | 'size';

/** A from 90, B from 80, C from 70, D from 60, F below */
export type ScoreGrade = 'A' | 'B' | 'C' | 'D' | 'F';

/**
 * Version of the scoring rules. Scores compare only between reports with the
 * same one: it goes up whenever a rule or its points change.
 */
export const SCORE_RUBRIC_VERSION = 1;

/** The points of each category, 100 together. A tool starts with all of them. */
export const SCORE_WEIGHTS: Readonly<Record<ScoreCategory, number>> = Object.freeze({
  discovery: 30,
  inputs: 30,
  outputs: 25,
  size: 15,
});

/** The most a document scores while something can keep an agent from getting any of its tools */
const UNUSABLE_MAX_SCORE = 50;

/** Descriptions shorter than this say what a tool is called, not when to use it (as in `lint()`) */
const SHORT_DESCRIPTION = 20;

/** Tokens that cost no points: of what a model reads of a tool, and of its output schema */
const FREE_TOOL_TOKENS = 1000;
const FREE_OUTPUT_TOKENS = 10000;

/** A name in a message is cut to this many characters */
const LONGEST_NAME = 100;

/**
 * How much of its responses a report reads for each operation, on average:
 * their media types, and the parts of their schemas. A real one has some
 * dozens. A document can use one huge response in every operation, which costs
 * generation nothing and would take minutes to read each time.
 */
const READS_PER_OPERATION = 1000;

/** Tool count and total tokens past which agents choose worse (the defaults of `analyzeToolSet`) */
const MANY_TOOLS = 40;
const MANY_TOKENS = 10000;

export interface ScoreIssue {
  /** Stable kebab-case code */
  code: string;
  severity: LintSeverity;
  /** Where the points are lost. Absent for `no-tool` and for an issue about the whole document. */
  category?: ScoreCategory;
  /**
   * What it costs the tool, or the document for an issue in
   * `ScoreReport.issues`. A category never goes below zero, so a tool can
   * lose less than its issues add up to.
   */
  points: number;
  message: string;
  /** How to fix it: in the spec, with an overlay, or with a generation option */
  hint: string;
}

/** One operation, scored as the tool it makes. */
export interface ToolScore {
  /** Absent when the operation makes no tool (issue `no-tool`, score 0) */
  name?: string;
  title?: string;
  /** As in `ToolMetadata.method`. Absent for a path whose `$ref` was not read: it counts as one operation. */
  method?: string;
  path: string;
  /** JSON Pointer of the operation. A parameter can be declared on its path instead: messages say so. */
  pointer: string;
  score: number;
  grade: ScoreGrade;
  /** 0 to 100 in each category */
  categories: Record<ScoreCategory, number>;
  /** Estimated tokens of what a model reads: name, description and input schema */
  tokens: number;
  /** Estimated tokens of the output schema, for a server that sends it (`toSdkTool` leaves out one that is no object) */
  outputSchemaTokens: number;
  /** Most points first */
  issues: ScoreIssue[];
}

/** What fixing one kind of issue everywhere is worth. */
export interface ScoreFix {
  code: string;
  /** How many tools have the issue */
  tools: number;
  /**
   * Points the document's score gains once no tool has the issue. For an error
   * that limits the score to 50, what lifting the limit gives: with two of
   * them, both have to be fixed. The other gains show once it is lifted. For
   * `no-tool`, the most there is to gain: what else an operation lacks shows
   * once it makes a tool.
   */
  gain: number;
  hint: string;
}

/** How well an agent can use the tools a document makes (`OpenAPIToolGenerator.score`). */
export interface ScoreReport {
  /** `SCORE_RUBRIC_VERSION` of the rules used */
  rubricVersion: number;
  /** 0 to 100: the mean of `tools`; at most 50 when the document or the schema of a tool is invalid */
  score: number;
  grade: ScoreGrade;
  /** Whether the document passes validation */
  valid: boolean;
  /** The mean of each category, 0 to 100 */
  categories: Record<ScoreCategory, number>;
  /** How many tools the document makes. Not part of the score: a large API is not a bad one. */
  toolCount: number;
  /** Sum of the tools' `tokens`. Not part of the score either. */
  tokens: number;
  outputSchemaTokens: number;
  /** Issues about the whole document */
  issues: ScoreIssue[];
  /** What to fix first: the errors of the whole document, then the kinds of issue tools have, largest gain first */
  fixes: ScoreFix[];
  /** Every operation the options select, in `generateTools()` order */
  tools: ToolScore[];
}

interface SelectedOperation {
  path: string;
  pathItem: unknown;
  entry: OperationEntry;
}

interface ToolOperation extends SelectedOperation {
  tool: McpOpenAPITool;
  /** The name the tool would have, had an earlier tool not taken it */
  takenName?: string;
}

interface SkippedOperation extends SelectedOperation {
  tool?: undefined;
  reason: string;
}

/** A path that is a `$ref` nobody read: nothing says which operations it has */
interface UnreadPath {
  path: string;
  entry?: undefined;
  tool?: undefined;
  reason: string;
}

/** An operation the options select: the tool it made, or why it made none. Internal. */
export type GeneratedOperation = ToolOperation | SkippedOperation | UnreadPath;

/** What is left to read of the responses of the document */
interface Reads {
  left: number;
}

/** What all operations of one report share */
interface Run {
  options: GenerateOptions;
  /** By its specification, a response without a schema returns nothing */
  isSwagger2: boolean;
  /** Whether a client target closed the objects of the tools: one that names no property then takes only `{}` */
  closesObjects: boolean;
  /** The names of the tools with each description, by `keyOf` it */
  toolsByDescription: ReadonlyMap<string, string[]>;
  isPattern: PatternCheck;
  reads: Reads;
  /** `isOpen` and `endlessList` for a schema of the document: many responses can share one, so each is read once */
  isOpen: (schema: unknown) => boolean;
  endlessList: (schema: unknown) => string | undefined;
}

interface Check {
  severity: LintSeverity;
  category?: ScoreCategory;
  hint: string;
}

/**
 * Every check; its points and message are given where it is made. A code
 * `lint()` has too means the same there. Internal: exported for the test that
 * holds `docs/score.md` to it.
 */
export const CHECKS = {
  // About the whole document
  'invalid-document': {
    severity: 'error',
    hint: 'Fix every error validate() lists: until then the score is at most 50.',
  },
  'invalid-tool-schemas': {
    severity: 'error',
    hint: 'Fix the invalid-input-schema and invalid-output-schema issues of the tools: until then the score is at most 50.',
  },
  'no-operations': {
    severity: 'error',
    hint: 'Add operations under paths, or select more of them: deprecated ones are left out by default.',
  },
  'large-tool-set': {
    severity: 'warning',
    hint: 'Load only the tools a task needs: select them by tag, path or method, or split them over several servers.',
  },
  // About one operation
  'no-tool': {
    severity: 'error',
    hint: 'Fix what the message names: until then no agent can call the operation.',
  },
  'missing-description': {
    severity: 'warning',
    category: 'discovery',
    hint: 'Add a summary that says what the operation does and when to use it: the tool shows it as its description.',
  },
  'vague-description': {
    severity: 'info',
    category: 'discovery',
    hint: "Say in the summary when to use the tool, or generate with descriptionStrategy 'combined' if the spec's description does.",
  },
  'shared-description': {
    severity: 'info',
    category: 'discovery',
    hint: 'Say in each summary what sets the tool apart from the others.',
  },
  'missing-operation-id': {
    severity: 'warning',
    category: 'discovery',
    hint: 'Add a short operationId that says what the operation does: it becomes the name of the tool.',
  },
  'duplicate-name': {
    severity: 'warning',
    category: 'discovery',
    hint:
      'Give each operation an operationId that differs from the others in its letters or digits, ' +
      'or its own name where x-mcp or a toolNameGenerator sets it.',
  },
  'cut-name': {
    severity: 'info',
    category: 'discovery',
    hint: 'Shorten the operationId (64 characters fit by default), or raise maxToolNameLength.',
  },
  'unsafe-get': {
    severity: 'warning',
    category: 'discovery',
    hint:
      'If it does, declare it as POST, or set readOnlyHint to false in the annotations of x-mcp. ' +
      'If not, say in the summary what it returns.',
  },
  'invalid-input-schema': {
    severity: 'error',
    category: 'inputs',
    hint: 'Correct the schema of the parameter or body property the message names.',
  },
  'credential-input': {
    severity: 'warning',
    category: 'inputs',
    hint: 'Declare it as a security scheme and remove the parameter: the server then sends it, and no secret reaches the model.',
  },
  'untyped-body': {
    severity: 'warning',
    category: 'inputs',
    hint:
      'List the properties of the body in its schema (a low maxSchemaDepth cuts them off), or give its ' +
      'additionalProperties a type if it is a map. Remove requestBody if the operation takes none.',
  },
  'untyped-inputs': {
    severity: 'warning',
    category: 'inputs',
    hint:
      'Give each parameter and body property a type, a list its items, and an object its properties, ' +
      'or the type of its additionalProperties when it is a map.',
  },
  'undescribed-inputs': {
    severity: 'info',
    category: 'inputs',
    hint:
      'Describe each parameter and each property of the body; for a body that is a list, a text or a file, its schema. ' +
      'OpenAPI 3.0 ignores a description next to a $ref.',
  },
  'missing-request-example': {
    severity: 'info',
    category: 'inputs',
    hint: 'Add an example to a property of the body, or to its media type and generate with includeExamples.',
  },
  'invalid-output-schema': {
    severity: 'error',
    category: 'outputs',
    hint: 'Correct the schema of the response the message names.',
  },
  'missing-success-response': {
    severity: 'warning',
    category: 'outputs',
    hint: 'Declare the success response with its schema, or 204 if it returns nothing.',
  },
  'missing-response-schema': {
    severity: 'warning',
    category: 'outputs',
    hint:
      'Give the response a schema that lists its properties (a low maxSchemaDepth cuts them off). ' +
      'If it returns nothing, declare 204 or an empty content.',
  },
  'missing-error-response': {
    severity: 'warning',
    category: 'outputs',
    hint: 'Declare the 4xx responses a caller can act on, or a default response, with a schema.',
  },
  'missing-error-schema': {
    severity: 'info',
    category: 'outputs',
    hint: 'Write one error schema that lists its properties, and use it in every error response.',
  },
  'unpaginated-list': {
    severity: 'warning',
    category: 'outputs',
    hint: 'Add a limit, page or cursor parameter, or maxItems when the list is always short.',
  },
  'heavy-tool': {
    severity: 'warning',
    category: 'size',
    hint:
      'Shorten what the message names, or generate with a lower maxSchemaDepth. maxProperties and ' +
      'maxDescriptionLength help with many properties and long descriptions.',
  },
  'heavy-output-schema': {
    severity: 'warning',
    category: 'size',
    hint: 'Generate with a lower maxSchemaDepth, or with maxProperties or maxDescriptionLength.',
  },
} satisfies Record<string, Check>;

function issue(code: keyof typeof CHECKS, points: number, message: string): ScoreIssue {
  const { hint, ...check }: Check = CHECKS[code];
  return { code, ...check, points, message, hint };
}

/** `most` points when all of them have the issue, fewer when some do, at least one */
const share = (most: number, some: number, all: number): number => Math.max(1, Math.round((most * some) / all));

/** A third of `most` each time `tokens` double past the free ones, so no better description costs many points at once */
const growing = (most: number, tokens: number, free: number): number =>
  Math.min(most, Math.ceil((most * Math.log2(tokens / free)) / 3));

/** Keywords that say nothing about which values a schema takes */
const ANNOTATION_KEYWORDS = new Set([
  '$comment',
  'default',
  'deprecated',
  'description',
  'example',
  'examples',
  'externalDocs',
  'nullable',
  'readOnly',
  'title',
  'writeOnly',
  'xml',
]);

/** Methods whose request normally has no body */
const BODYLESS_METHODS = new Set(['get', 'head', 'delete', 'options', 'trace']);

/**
 * The start of a text, which is enough to tell what it is. A document can use
 * one endless text in every tool, and a check that reads all of it each time
 * takes minutes.
 */
const startOf = (text: string): string => text.slice(0, 200);

/**
 * A text as the key of a map: of a long one its length and its two ends.
 * Engines tell texts past 16,383 characters apart only by comparing them.
 */
const keyOf = (text: string): string =>
  text.length > 2000 ? `${text.length} ${text.slice(0, 1000)}${text.slice(-1000)}` : text;

/** `pageToken`, `page[token]` and `Page-Token` as `page_token` */
const snakeCase = (name: string): string =>
  startOf(name)
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z\d]+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase();

/** The name of an input that pages through a list or limits it. `token` alone is no page, nor is `page_id` or `start_date`. */
const PAGING_NAME = new RegExp(
  `^(?:${[
    'after|before|count|first|last|marker|max|next|rows|since|size|skip|start|top',
    '(?:max_)?page(?:_?(?:count|cursor|index|key|limit|no|num|number|offset|size|start|token))?|pag(?:ing|ination)(?:_\\w+)?',
    '(?:\\w+_)?per_?page|(?:current|next|start|starting)_page(?:_token)?',
    '(?:\\w+_)?cursor(?:_\\w+)?',
    '(?:(?:page|record|result|row|start)_)?offset',
    '(?:(?:items?|max|page|query|records?|results?|rows?)_)?limit',
    'starting_after|ending_before|start_(?:at|from|index|key|position|row)',
    '(?:max|min|since)_id',
    '(?:continuation|pagination|resume|scroll|skip|sync)_?(?:id|key|marker|token)',
    '(?:\\w+_)?next_?(?:\\w+_)?(?:id|key|marker|token)',
    '(?:batch|chunk|fetch|max|num|records?|results?)_?(?:count|entries|items|keys|num|records|results|rows|size)',
  ].join('|')})$`,
);

/** The edges of a period, which limits a list too: `from` and `to`, `start_time` and `end_time`, `created_after` and `created_before` */
const PERIOD_NAMES = [
  /^(?:(?:after|begin|from|since|start)(?:_|$)|min_(?:date|time))|_(?:after|begin|from|since|start)$/,
  /^(?:(?:before|end|to|until)(?:_|$)|max_(?:date|time))|_(?:before|end|to|until)$/,
];

/** What a parameter that says who calls is named. In a header a prefix can come first: `xi-api-key`. */
const CREDENTIAL_NAME = new RegExp(
  `^(\\w+_)?(?:${[
    '(?:access|api|app|application|auth|subscription)_?key',
    '(?:access|api|auth|authentication|bearer|oauth|private)_?token',
    'authorization|client_secret|secret_access_key',
  ].join('|')})$`,
);

/** What a query parameter is named that can say who calls or what the call is about: its description tells */
const AMBIGUOUS_NAME = /^(?:app_?key|application_?key|key|token)$/;
const CREDENTIAL_TEXT = /\b(?:access|api|bearer|o?auth\w*)[ -]?(?:key|token)\b/i;

/** Properties of an answer that tell about the call, not what it returns */
const REPORT_NAMES = new Set(['errors', 'links', 'messages', 'meta', 'warnings']);

/** How a description starts when the operation changes something: `Revokes a token.` */
const CHANGES_SOMETHING = new RegExp(
  `^(?:${[
    'activate|add|approve|archive|assign|block|cancel|change|clear|close|create|deactivate|delete|deny|disable|dismiss',
    'enable|import|insert|install|invite|join|lock|merge|modify|move|mute|open|pause|post|publish|purge|push|register',
    'reject|remove|rename|replace|reset|restart|restore|resume|revoke|rotate|save|schedule|send|set|share|start|stop',
    'submit|suspend|sync|terminate|transfer|trigger|uninstall|unlock|update|upload',
  ].join('|')})(?:e?s)?\\s+(?:a|all|an|any|existing|multiple|new|one|the|this|your)\\b`,
  'i',
);

/** What a client target adds to a description: it describes nothing */
const TARGET_NOTES = new RegExp(
  [
    'May be null\\.',
    'Alternative types accepted: [\\w, ]+\\.',
    '\\d+ alternative schema variant\\(s\\) omitted for client compatibility:(?: (?:type \\w+|variant \\d+)[;.])*',
    '\\(format: [^)]*\\)',
  ].join('|'),
  'g',
);

/** Types that say nothing without the properties of the object or the items of the list */
const CONTAINER_TYPES = new Set<unknown>([undefined, 'array', 'null', 'object']);

const hasType = (schema: unknown, type: string): boolean => [ownProperty(schema, 'type')].flat().includes(type);

/** For the schemas of a tool, which generation has bounded */
const UNLIMITED: Reads = { left: Infinity };

/** The schemas a schema combines, and its own */
function* combined(root: unknown, reads = UNLIMITED): Iterable<unknown> {
  const schemas = new Set([root]);
  // Grows while it is read; a set, as a document's schemas can hold themselves
  for (const schema of schemas) {
    if (reads.left < 0) return;
    yield schema;
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      const members = [ownProperty(schema, keyword)].flat();
      reads.left -= members.length;
      for (const member of members) schemas.add(member);
    }
  }
}

/** The properties a schema names, each with its schema in every alternative that has it */
function propertiesOf(root: unknown, reads = UNLIMITED): Map<string, unknown[]> {
  const properties = new Map<string, unknown[]>();
  for (const schema of combined(root, reads)) {
    const named = ownProperty(schema, 'properties');
    if (!isSpecObject(named)) continue; // A text would be read as a property for each character
    const entries = Object.entries(named);
    reads.left -= entries.length;
    for (const [name, property] of entries) {
      const known = properties.get(name);
      if (known) known.push(property);
      else properties.set(name, [property]);
    }
  }
  return properties;
}

const isDetailed = (schema: unknown, reads = UNLIMITED): boolean => propertiesOf(schema, reads).size > 0;

/**
 * Whether a schema does not say what it takes: any value, an object without
 * named properties, or a list or a combination of such. An object that is
 * closed takes only `{}`, and says so unless `ignoresClosed`.
 */
function isOpen(root: unknown, ignoresClosed = false, reads = UNLIMITED): boolean {
  const schemas = new Set([root]);
  // Grows while it is read
  for (const schema of schemas) {
    if (!isSpecObject(schema)) continue;
    const { type, properties, required = [], additionalProperties, items, allOf, anyOf, oneOf, ...rest } = schema;
    const names = [isSpecObject(properties) ? Object.keys(properties) : [], required].flat(2);
    const keywords = Object.keys(rest);
    const parts = [additionalProperties, items, allOf, anyOf, oneOf].flat();
    reads.left -= names.length + keywords.length + parts.length;
    const isClosed = additionalProperties === false && !ignoresClosed;
    const constrains = keywords.some((key) => !ANNOTATION_KEYWORDS.has(key) && !key.startsWith('x-'));
    const isContainer = [type].flat().every((name) => CONTAINER_TYPES.has(name));
    if (names.length > 0 || isClosed || constrains || !isContainer || reads.left < 0) return false;
    for (const part of parts) schemas.add(part);
  }
  return true;
}

/** Whether the description of an input, or of a schema it combines, says more than its name does */
function isDescribed(root: unknown, name: string): boolean {
  const letters = (value: string): string => startOf(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  for (const schema of combined(root)) {
    const description = ownProperty(schema, 'description');
    if (typeof description !== 'string') continue;
    const text = startOf(description).replace(TRUNCATION_NOTE, '').replace(TARGET_NOTES, '');
    if (/\p{L}/u.test(text) && letters(text) !== letters(name)) return true;
  }
  return false;
}

/** Whether a parameter says who calls, which is not the agent's to know. No security scheme can be in a path or a body. */
function isCredential({ type, key }: ParameterMapper, schema: unknown): boolean {
  if (type === 'path' || type === 'body') return false;
  const name = snakeCase(key).replace(/^x_/, '');
  if (type === 'query' && AMBIGUOUS_NAME.test(name)) {
    const description = ownProperty(schema, 'description');
    return typeof description === 'string' && CREDENTIAL_TEXT.test(startOf(description));
  }
  const match = CREDENTIAL_NAME.exec(name);
  return name === 'token' || (match !== null && (type !== 'query' || match[1] === undefined));
}

/** Whether a body is a text or a file, as its media type says: its schema needs no type. A `*` says nothing. */
function isRaw({ wholeBody, serialization }: ParameterMapper, schema: unknown): boolean {
  const mediaType = serialization?.contentType ?? '*';
  if (!wholeBody || mediaType.startsWith('*') || ownProperty(schema, 'type') !== undefined) return false;
  return ['binary', 'text'].includes(String(classifyBodyMediaType(mediaType)));
}

/** A parameter that is still a `$ref`, with `dereference: false`: its input has no name in the request */
const isUnread = ({ key }: Partial<ParameterMapper>): boolean => key === undefined;

/** What an agent fills in: a parameter, or a property of the body */
interface Input {
  /** As a message names it */
  label: string;
  /** Its own name in the request, in snake case */
  name: string;
  type: ParameterMapper['type'];
  required: boolean;
  /** More than one when alternatives of the body have the property */
  schemas: unknown[];
  isTyped: boolean;
  isDescribed: boolean;
}

interface ToolInputs {
  inputs: Input[];
  /** The label of each parameter that holds a credential */
  credentials: string[];
  /** The body, when it has nothing to fill in and so is no input */
  emptyBody?: ParameterMapper;
}

function readInputs({ tool, pathItem, entry }: ToolOperation, { closesObjects }: Run): ToolInputs {
  const list = (owner: unknown): unknown[] => [ownProperty(owner, 'parameters')].flat();
  const declared = new Map<string, ParameterSlot>();
  for (const slot of analyzeParameters(list(pathItem), list(entry.operation)).effective) {
    declared.set(`${ownProperty(slot.parameter, 'in')} ${ownProperty(slot.parameter, 'name')}`, slot);
  }

  const inputs: Input[] = [];
  const credentials: string[] = [];
  let emptyBody: ParameterMapper | undefined;
  for (const mapping of tool.mapper) {
    const { inputKey, key: name, type, required = false } = mapping;
    const schema = ownProperty(tool.inputSchema.properties, inputKey);
    // `includeSecurityInInput` makes an input of a security scheme, and a client target can leave out one that takes no value
    if (mapping.security !== undefined || schema === undefined || isUnread(mapping)) continue;

    const slot = declared.get(`${type} ${name}`);
    const label = slot?.level === 'path' ? `${inputKey} (declared on the path)` : inputKey;
    const needsNoType = isRaw(mapping, schema);
    if (isCredential(mapping, schema)) {
      credentials.push(label);
    } else if (mapping.wholeBody && !needsNoType && isOpen(schema, true)) {
      emptyBody = mapping;
    } else if ((mapping.wholeBody || mapping.wholeQuery) && isDetailed(schema)) {
      // A body that stays whole, with alternatives for example, is filled in property by property too
      const needed = new Set([ownProperty(schema, 'required')].flat());
      for (const [property, schemas] of propertiesOf(schema)) {
        inputs.push({
          label: `${inputKey}.${property}`,
          name: snakeCase(property),
          type,
          required: needed.has(property),
          schemas,
          isTyped: !schemas.some((one) => isOpen(one, closesObjects)),
          isDescribed: schemas.every((one) => isDescribed(one, property)),
        });
      }
    } else {
      // A parameter without a schema is invalid, and made a plain string input
      const isBare = slot !== undefined && ['$ref', 'schema', 'content'].every((key) => ownProperty(slot.parameter, key) === undefined);
      inputs.push({
        label,
        name: snakeCase(name),
        type,
        required,
        schemas: [schema],
        isTyped: needsNoType || (!isBare && !isOpen(schema, closesObjects)),
        isDescribed: isDescribed(schema, name),
      });
    }
  }
  return { inputs, credentials, emptyBody };
}

function discoveryIssues({ tool, takenName, path, entry }: ToolOperation, { options, toolsByDescription }: Run): ScoreIssue[] {
  const { operation } = entry;
  const issues: ScoreIssue[] = [];
  const overrides = extractExtensionSettings(operation);

  const length = tool.description.length;
  const own = overrides.description ?? (operation.summary?.trim() || operation.description?.trim());
  if (!own || own === `${wireMethod(entry.method)} ${path}`) {
    const message = 'Nothing says what the operation does: the agent reads only its method and path.';
    issues.push(issue('missing-description', 20, message));
  } else {
    if (length < SHORT_DESCRIPTION) {
      const message = `The description has only ${length} characters: '${messageText(tool.description)}'.`;
      issues.push(issue('vague-description', 5, message));
    }
    // Names one: listing the others for each tool would be quadratic
    const sameDescription = toolsByDescription.get(keyOf(tool.description))!;
    const other = sameDescription.find((name) => name !== tool.name);
    if (other !== undefined) {
      const message = `${sameDescription.length - 1} other tool(s) have the same description, such as '${other}'.`;
      issues.push(issue('shared-description', 5, message));
    }
  }

  const id = overrides.name || operation.operationId;
  if (takenName !== undefined) {
    const message = `Another tool already has the name '${takenName}', so this one ends in a hash.`;
    issues.push(issue('duplicate-name', 8, message));
  } else if (options.namingStrategy?.toolNameGenerator === undefined) {
    if (!id) {
      const message = 'The operation has no operationId: the tool is named after its method and path.';
      issues.push(issue('missing-operation-id', 10, message));
    } else if (id.length > tool.name.length && /(?:^|_)[\da-f]{8}$/.test(tool.name) && !id.includes(tool.name.slice(-8))) {
      const message = `The operationId has ${id.length} characters, so the name is cut and ends in a hash.`;
      issues.push(issue('cut-name', 3, message));
    }
  }

  // An author who sets the annotation has answered the question
  const isInferred = overrides.annotations?.readOnlyHint === undefined;
  if (tool.annotations?.readOnlyHint && isInferred && CHANGES_SOMETHING.test(startOf(tool.description))) {
    const message =
      `The tool says it is read-only, as its method is ${wireMethod(entry.method)}, so a client can run it without asking. ` +
      `Its description says it changes something: '${messageText(tool.description)}'.`;
    issues.push(issue('unsafe-get', 10, message));
  }
  return issues;
}

function inputIssues({ tool, entry }: ToolOperation, { inputs, credentials, emptyBody }: ToolInputs, run: Run): ScoreIssue[] {
  const issues: ScoreIssue[] = [];
  const problems = findSchemaProblems(tool.inputSchema, run.isPattern);
  if (tool.mapper.some(isUnread) || isReferenceObject(entry.operation.requestBody)) {
    problems.push('it lacks a parameter or the body, a $ref that was not read as dereference is false');
  }
  if (problems.length > 0) {
    issues.push(issue('invalid-input-schema', 30, `The input schema is not valid JSON Schema: ${listNames(problems)}.`));
  }

  if (credentials.length > 0) {
    const message = `The agent has to fill in a credential itself: ${listNames(credentials, LONGEST_NAME)}.`;
    issues.push(issue('credential-input', 10, message));
  }

  const schemaOf = ({ inputKey }: ParameterMapper): unknown => ownProperty(tool.inputSchema.properties, inputKey);
  if (emptyBody !== undefined) {
    // Read from the document, as a client target can have closed the object
    const media = ownProperty(ownProperty(entry.operation.requestBody, 'content'), String(emptyBody.serialization?.contentType));
    const takesNothing = ownProperty(ownProperty(media, 'schema'), 'additionalProperties') === false;
    // Little harm in one that takes only `{}`, or that the agent can leave out where no body is expected
    const harmless = takesNothing || (BODYLESS_METHODS.has(entry.method) && !emptyBody.required);
    const message = `The body names no field: the agent gets an input '${messageText(emptyBody.inputKey)}' it cannot fill in.`;
    issues.push(issue('untyped-body', harmless ? 5 : 20, message));
  }

  const labels = (some: Input[]): string => listNames(some.map(({ label }) => label), LONGEST_NAME);
  const untyped = inputs.filter(({ isTyped }) => !isTyped);
  if (untyped.length > 0) {
    const message = `${untyped.length} of ${inputs.length} input(s) do not say what they take: ${labels(untyped)}.`;
    issues.push(issue('untyped-inputs', share(15, untyped.length, inputs.length), message));
  }
  const undescribed = inputs.filter((input) => !input.isDescribed);
  if (undescribed.length > 0) {
    const message = `${undescribed.length} of ${inputs.length} input(s) have no description, or one that only repeats the name: ${labels(undescribed)}.`;
    issues.push(issue('undescribed-inputs', share(12, undescribed.length, inputs.length), message));
  }

  const body = inputs.flatMap(({ type, schemas }) => (type === 'body' ? schemas : []));
  const isNested = body.some((schema) =>
    [schema, ownProperty(schema, 'items'), ownProperty(schema, 'additionalProperties')].some((part) => isDetailed(part)),
  );
  if (isNested && !tool.mapper.some((mapping) => mapping.type === 'body' && schemaHasExample(schemaOf(mapping)))) {
    issues.push(issue('missing-request-example', 3, 'The body has nested objects, and the agent sees no example of it.'));
  }
  return issues;
}

/** What a response declares for each of its media types; nothing for a reference that was not read */
function contentOf(response: unknown, { reads }: Run): Array<[mediaType: string, media: unknown]> {
  const content = ownProperty(response, 'content');
  const entries = isSpecObject(content) ? Object.entries(content) : [];
  reads.left -= entries.length;
  return entries;
}

/**
 * Whether a response says what it returns: a schema, the schema of a stream's
 * items, or a format that needs none (`image/png`). A reference that was not
 * read gets the benefit of the doubt.
 */
function saysWhatItReturns(response: unknown, run: Run): boolean {
  return (
    isReferenceObject(response) ||
    contentOf(response, run).some(
      ([mediaType, media]) =>
        !run.isOpen(ownProperty(media, 'schema')) ||
        ownProperty(media, 'itemSchema') !== undefined ||
        !(isJsonMediaType(mediaType) || mediaType.startsWith('*')),
    )
  );
}

/** What the tool shows of each response, by its status: of several, a client target keeps the schemas in `x-variants` */
function shownResponses(outputSchema: unknown): Map<unknown, unknown> {
  const schemas = [outputSchema, ownProperty(outputSchema, 'anyOf'), ownProperty(outputSchema, 'x-variants')].flat();
  return new Map(schemas.map((schema) => [ownProperty(schema, 'x-status-code'), schema]));
}

/** What in an answer is a list without a limit: all of it, or a property that lists objects */
function endlessList(schema: unknown, reads: Reads): string | undefined {
  // `items: false` closes a tuple
  const isEndless = (value: unknown): boolean =>
    hasType(value, 'array') && ownProperty(value, 'maxItems') === undefined && ownProperty(value, 'items') !== false;
  if (isEndless(schema)) return 'the answer';
  const properties = propertiesOf(schema, reads);
  const listsObjects = (value: unknown): boolean => isEndless(value) && isDetailed(ownProperty(value, 'items'), reads);
  const lists = [...properties].filter(([name, schemas]) => !REPORT_NAMES.has(name) && schemas.some(listsObjects));
  // An order has an id and lists its lines: one thing, not a page of them. Nor is one with several lists
  return properties.has('id') || lists.length !== 1 ? undefined : `'${messageText(lists[0][0], LONGEST_NAME)}'`;
}

/** A problem of the output schema with the response to correct */
function inResponse(outputSchema: unknown, problem: string): string {
  const statusOf = (schema: unknown): unknown => ownProperty(schema, 'x-status-code');
  const only = statusOf(outputSchema);
  if (only !== undefined) return `response ${only || 'default'}, ${problem}`;
  // The union of several, each with its status: `/anyOf/1/properties/id/type is ...`
  const responses = [ownProperty(outputSchema, 'anyOf')].flat();
  return problem.replace(/^\/anyOf\/(\d+)(?=\/)/, (_, index) => `response ${statusOf(responses[index])}, `);
}

function outputIssues(operation: ToolOperation, inputs: Input[], run: Run): ScoreIssue[] {
  const { outputSchema } = operation.tool;
  const problems = findSchemaProblems(outputSchema, run.isPattern).map((problem) => inResponse(outputSchema, problem));
  const message = `The output schema is not valid JSON Schema: ${listNames(problems)}.`;
  const invalid = problems.length === 0 ? [] : [issue('invalid-output-schema', 25, message)];

  const found = run.reads.left > 0 ? responseIssues(operation, inputs, run) : [];
  // Responses that were not read to the end get the benefit of the doubt
  return run.reads.left > 0 ? [...invalid, ...found] : invalid;
}

/** The issues of what the document declares, of which the tool shows only a part */
function responseIssues({ tool, path, entry }: ToolOperation, inputs: Input[], run: Run): ScoreIssue[] {
  const issues: ScoreIssue[] = [];
  const declared: unknown = entry.operation.responses;
  const responses = isSpecObject(declared) ? Object.entries(declared) : [];
  run.reads.left -= responses.length;
  // `2` is `200` and `2XX`
  const inClass = (...classes: string[]) => responses.filter(([key]) => classes.includes(String(readStatusKey(key))[0]));
  const keysOf = (some: typeof responses): string => listNames(some.map(([key]) => key));
  const byDefault = responses.filter(([key]) => key === 'default');
  // A 304 is no answer of its own. `default` stands for success only when none is declared, and always for errors
  const declaredSuccesses = inClass('2', '3').filter(([key]) => key !== '304');
  const successes = declaredSuccesses.length > 0 ? declaredSuccesses : byDefault;
  const errors = [...inClass('4', '5'), ...byDefault];
  const isHead = entry.method === 'head';
  const isRead = entry.method === 'get' || entry.method === 'query';

  // An empty `content` says that nothing is returned
  const isDeclaredEmpty = ([, response]: [string, unknown]): boolean =>
    isSpecObject(ownProperty(response, 'content')) && contentOf(response, run).length === 0;
  // So does none in Swagger 2.0, but a read that returns nothing is an omission. The answer to a HEAD request has no body, nor has a 204, a 205 or a redirect
  const isEmpty = (success: [string, unknown]): boolean =>
    isHead ||
    /^(?:20[45]|3)/.test(success[0]) ||
    isDeclaredEmpty(success) ||
    (run.isSwagger2 && !isRead && ownProperty(success[1], 'content') === undefined);

  const shown = shownResponses(tool.outputSchema);
  const isShown = ([key, response]: [string, unknown]): boolean => {
    if (!saysWhatItReturns(response, run)) return false;
    // Unless a depth cut left nothing of its schema. The tool gives `default` as 0
    const schema = shown.get(readStatusKey(key) ?? 0);
    const isCutAway = schema !== undefined && isOpen(schema, run.closesObjects);
    return !isCutAway || contentOf(response, run).every(([, media]) => run.isOpen(ownProperty(media, 'schema')));
  };

  if (successes.length === 0) {
    const message = 'No success response is declared: the agent cannot know what it gets back.';
    issues.push(issue('missing-success-response', 15, message));
  } else if (!successes.some((success) => isEmpty(success) || isShown(success))) {
    const message = `The success response (${keysOf(successes)}) does not say what it returns.`;
    // The answer is all a read is for
    issues.push(issue('missing-response-schema', isRead ? 12 : 5, message));
  }

  if (errors.length === 0) {
    const message = 'No error response is declared: the agent cannot know how a call fails.';
    issues.push(issue('missing-error-response', 10, message));
  } else if (!isHead && !errors.some((error) => isDeclaredEmpty(error) || isShown(error))) {
    const message = `The error responses (${keysOf(errors)}) do not say what they return.`;
    issues.push(issue('missing-error-schema', 5, message));
  }

  // `GET /orders/{id}` returns one order: a list inside it is not one to page through
  const readsOne = path.split('/').filter(Boolean).at(-1)?.includes('{');
  // A path parameter (`/pages/{page}/notes`) names a thing, not a part of the list
  const asked = inputs.filter(({ type }) => type !== 'path');
  const isLimited =
    // The ids to return limit it too
    asked.some(({ name, required }) => PAGING_NAME.test(name) || (required && /(?:^|_)ids$/.test(name))) ||
    PERIOD_NAMES.every((edge) => asked.some(({ name }) => edge.test(name)));
  if (isRead && !readsOne && !isLimited) {
    // Each schema once: many responses and media types can share one
    const schemas = new Set(successes.flatMap(([, response]) => contentOf(response, run).map(([, media]) => ownProperty(media, 'schema'))));
    const list = [...schemas].map(run.endlessList).find(Boolean);
    if (list !== undefined) {
      const message = `Nothing limits how many items ${list} holds, and no input pages through them.`;
      issues.push(issue('unpaginated-list', 5, message));
    }
  }
  return issues;
}

function sizeIssues({ description }: McpOpenAPITool, inputs: Input[], tokens: number, outputSchemaTokens: number): ScoreIssue[] {
  const issues: ScoreIssue[] = [];
  if (tokens > FREE_TOOL_TOKENS) {
    let largest = { part: 'the description', size: estimateJsonTokens(description) };
    for (const { label, schemas } of inputs) {
      const size = estimateJsonTokens(schemas);
      if (size > largest.size) largest = { part: `input '${messageText(label, LONGEST_NAME)}'`, size };
    }
    const message =
      `The tool takes about ${tokens} tokens of each conversation it is in; up to ${FREE_TOOL_TOKENS} cost nothing. ` +
      `The largest part is ${largest.part}, with about ${largest.size}.`;
    issues.push(issue('heavy-tool', growing(10, tokens, FREE_TOOL_TOKENS), message));
  }
  if (outputSchemaTokens > FREE_OUTPUT_TOKENS) {
    const message =
      `The output schema takes about ${outputSchemaTokens} tokens of every list of tools that carries it; ` +
      `up to ${FREE_OUTPUT_TOKENS} cost nothing.`;
    issues.push(issue('heavy-output-schema', growing(5, outputSchemaTokens, FREE_OUTPUT_TOKENS), message));
  }
  return issues;
}

/** `read` that reads each schema once */
function once<T>(read: (schema: unknown) => T): (schema: unknown) => T {
  const known = new Map<unknown, T>();
  return (schema) => {
    if (!known.has(schema)) known.set(schema, read(schema));
    return known.get(schema) as T;
  };
}

/** The points each category keeps after its issues; none goes below zero */
function pointsLeft(issues: ScoreIssue[]): Record<ScoreCategory, number> {
  const left = { ...SCORE_WEIGHTS };
  for (const { category, points } of issues) {
    if (category !== undefined) left[category] = Math.max(0, left[category] - points);
  }
  return left;
}

function totalPoints({ discovery, inputs, outputs, size }: Record<ScoreCategory, number>): number {
  return discovery + inputs + outputs + size;
}

function eachCategory(value: (category: ScoreCategory) => number): Record<ScoreCategory, number> {
  return {
    discovery: Math.round(value('discovery')),
    inputs: Math.round(value('inputs')),
    outputs: Math.round(value('outputs')),
    size: Math.round(value('size')),
  };
}

function gradeOf(score: number): ScoreGrade {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  return score >= 60 ? 'D' : 'F';
}

function scoreOperation(generated: GeneratedOperation, run: Run): ToolScore {
  const { path, entry } = generated;
  const operation =
    entry === undefined
      ? { path, pointer: jsonPointer('paths', path) }
      : { method: entry.method, path, pointer: operationPointer(path, entry) };
  if (generated.tool === undefined) {
    return {
      ...operation,
      score: 0,
      grade: 'F',
      categories: eachCategory(() => 0),
      tokens: 0,
      outputSchemaTokens: 0,
      issues: [issue('no-tool', 100, generated.reason)],
    };
  }

  const { name, title, description, inputSchema, outputSchema } = generated.tool;
  const tokens = estimateJsonTokens({ name, description, inputSchema });
  const outputSchemaTokens = outputSchema === undefined ? 0 : estimateJsonTokens(outputSchema);
  const filledIn = readInputs(generated, run);
  const issues = [
    ...discoveryIssues(generated, run),
    ...inputIssues(generated, filledIn, run),
    ...outputIssues(generated, filledIn.inputs, run),
    ...sizeIssues(generated.tool, filledIn.inputs, tokens, outputSchemaTokens),
  ].sort((a, b) => b.points - a.points);

  const left = pointsLeft(issues);
  const score = totalPoints(left);
  return {
    name,
    ...(title !== undefined && { title }),
    ...operation,
    score,
    grade: gradeOf(score),
    categories: eachCategory((category) => (100 * left[category]) / SCORE_WEIGHTS[category]),
    tokens,
    outputSchemaTokens,
    issues,
  };
}

/** Each kind of issue with what the document's score gains once no tool has it */
function rankFixes(tools: ToolScore[]): ScoreFix[] {
  const fixes = new Map<string, ScoreFix>();
  for (const { score, issues } of tools) {
    for (const { code, hint } of issues) {
      const fix = fixes.get(code) ?? { code, tools: 0, gain: 0, hint };
      fix.tools++;
      fix.gain += totalPoints(pointsLeft(issues.filter((other) => other.code !== code))) - score;
      fixes.set(code, fix);
    }
  }
  return [...fixes.values()]
    .map((fix) => ({ ...fix, gain: Math.round((10 * fix.gain) / tools.length) / 10 }))
    .sort((a, b) => b.gain - a.gain || (a.code < b.code ? -1 : 1));
}

/**
 * Scores the tools `operations` made with `options`. `errors` are the
 * document's validation errors. Internal: `OpenAPIToolGenerator.score` calls it.
 */
export function scoreOperations(
  operations: GeneratedOperation[],
  errors: ValidationErrorDetail[],
  options: GenerateOptions,
  isSwagger2: boolean,
): ScoreReport {
  const toolsByDescription = new Map<string, string[]>();
  for (const { tool } of operations) {
    if (tool === undefined) continue;
    const key = keyOf(tool.description);
    const names = toolsByDescription.get(key);
    if (names) names.push(tool.name);
    else toolsByDescription.set(key, [tool.name]);
  }

  // As if there were 1,000 more, so that a small document can have a large response
  const reads = { left: READS_PER_OPERATION * (operations.length + 1000) };
  const run: Run = {
    options,
    isSwagger2,
    closesObjects: options.target === 'openai',
    toolsByDescription,
    isPattern: patternCheck(),
    reads,
    isOpen: once((schema) => isOpen(schema, false, reads)),
    endlessList: once((schema) => endlessList(schema, reads)),
  };
  const tools = operations.map((operation) => scoreOperation(operation, run));
  const sum = (value: (tool: ToolScore) => number): number => tools.reduce((total, tool) => total + value(tool), 0);
  const mean = (value: (tool: ToolScore) => number): number => sum(value) / Math.max(1, tools.length);
  const namesOf = (some: ToolScore[]): string[] => some.flatMap(({ name }) => name ?? []);

  const invalid = namesOf(tools.filter((tool) => tool.issues.some(({ code }) => code.startsWith('invalid-'))));
  const earned = Math.round(mean((tool) => tool.score));
  const score = errors.length > 0 || invalid.length > 0 ? Math.min(earned, UNUSABLE_MAX_SCORE) : earned;
  const toolCount = namesOf(tools).length;
  const tokens = sum((tool) => tool.tokens);

  const issues: ScoreIssue[] = [];
  const fixes: ScoreFix[] = [];
  const addError = (error: ScoreIssue, affected: number): void => {
    issues.push(error);
    fixes.push({ code: error.code, tools: affected, gain: error.points, hint: error.hint });
  };
  if (errors.length > 0) {
    const first = messageText(errors[0].message, 300);
    const message =
      `The document has ${errors.length} validation error(s), and generateTools() refuses it by default. ` +
      `The first: ${first}`;
    addError(issue('invalid-document', earned - score, message), tools.length);
  }
  if (invalid.length > 0) {
    const message =
      `${invalid.length} tool(s) have a schema that is not valid JSON Schema: ${listNames(invalid)}. ` +
      'One can be enough for a client, or the API of a model, to refuse all tools.';
    addError(issue('invalid-tool-schemas', earned - score, message), invalid.length);
  }
  if (tools.length === 0) {
    addError(issue('no-operations', 100, 'No operation is left to make a tool of.'), 0);
  }
  if (toolCount > MANY_TOOLS || tokens > MANY_TOKENS) {
    const message =
      `${toolCount} tool(s) take about ${tokens} tokens: agents choose worse past about ${MANY_TOOLS} tools ` +
      `or ${MANY_TOKENS} tokens.`;
    issues.push(issue('large-tool-set', 0, message));
  }

  return {
    rubricVersion: SCORE_RUBRIC_VERSION,
    score,
    grade: gradeOf(score),
    valid: errors.length === 0,
    categories: eachCategory((category) => mean((tool) => tool.categories[category])),
    toolCount,
    tokens,
    outputSchemaTokens: sum((tool) => tool.outputSchemaTokens),
    issues,
    fixes: [...fixes, ...rankFixes(tools)],
    tools,
  };
}
