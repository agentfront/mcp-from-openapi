import { isSpecObject, jsonPointer, ownProperty, wireMethod, type OperationEntry } from 'openapi-spec';
import type { GenerateOptions, McpOpenAPITool, ParameterMapper, ValidationErrorDetail } from './types';
import { isReferenceObject, MAX_DIAGNOSTICS } from './types';
import { extractExtensionSettings } from './annotations';
import { hasExample, listNames, onceBySchema, paginationParameters, returnsList, UNLIMITED, type LintSeverity, type Reads } from './lint';
import { classifyBodyMediaType } from './media-type';
import { once } from './once';
import { outsideReferences, referenceTexts, type ReferenceTexts } from './outside-references';
import { analyzeParameters, isJsonMediaType, textOf, type ParameterSlot } from './parameter-resolver';
import { readStatusKey, responseDescription, responseMediaType } from './response-builder';
import { TRUNCATION_NOTE } from './schema-builder';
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
 * How much a report reads for each operation, on average: the responses, and
 * the properties and parts of schemas that say no type at once. Real APIs have
 * up to 120. A document can wrap one huge schema in another for every
 * operation, which costs generation nothing and would take minutes to read
 * each time. Up to this limit, reading takes about as long as making the tools.
 */
const READS_PER_OPERATION = 300;

/** What is read of the start of a description or a path */
const LONGEST_READ = 1000;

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
  /** 0 to 100: the mean of `tools`; at most 50 when the document is invalid, or no client can read the schema of a tool */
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

/**
 * What all operations of one report share. Its functions read each text and
 * each part of the document once: a document can use one in all operations,
 * which costs generation nothing.
 */
interface Run {
  options: GenerateOptions;
  /** By its specification, a response without a schema returns nothing */
  isSwagger2: boolean;
  /** Whether a client target closed the objects of the tools: one that names no property then takes only `{}` */
  closesObjects: boolean;
  /** For each tool, the start of its description and the names of all that have it */
  descriptions: ReadonlyMap<McpOpenAPITool, { start: string; names: string[] }>;
  /** What is left to read of the document and its tools (`READS_PER_OPERATION`) */
  reads: Reads;
  /** For the schema of a body, whether a property leads back to it (`leadsBack`) */
  leadsBack: (body: unknown) => (name: string) => boolean;
  answerOf: (response: unknown) => Answer;
  endlessList: (schema: unknown) => EndlessList | undefined;
  /**
   * `isOpen` for a schema of the document, as if it were one of a tool: a
   * client target can have closed its objects, and left out what its
   * description says
   */
  isOpenInTool: (schema: unknown) => boolean;
  placeOf: (path: string) => Place;
  /** For the start of a text (`startOf`) */
  lettersOf: (text: string) => string;
  namesOf: (key: string) => string[];
  /** `pattern.exec(name)` */
  match: (pattern: RegExp, name: string) => RegExpExecArray | null;
  referenceTexts: ReferenceTexts;
}

interface Check {
  severity: LintSeverity;
  category?: ScoreCategory;
  hint: string;
}

/** Where the description of a tool comes from */
const SHOWN_TEXT = 'the summary, unless x-mcp or descriptionStrategy picks another text';

/** Why a tool can show less of a schema than the document has */
const CUT_OFF = '(a low maxSchemaDepth or dereference: false cuts them off)';

const UNREAD_REFERENCE_HINT =
  'Generate with dereference: true. For a $ref to another file or URL, let the generator read it (refResolution), ' +
  'or move that schema into the document.';

/**
 * Every check; its points and message are given where it is made. A code
 * `lint()` has too names the same gap there, and is given here only where it
 * costs an agent something. Internal: exported for the test that holds
 * `docs/score.md` to it.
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
  'unread-schemas': {
    severity: 'warning',
    hint: 'Make large schemas smaller, above all those many operations use, or score the document in parts.',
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
    hint:
      `Say when to use the tool in the text it shows: ${SHOWN_TEXT}. ` +
      "descriptionStrategy 'combined' shows the spec's description too.",
  },
  'shared-description': {
    severity: 'info',
    category: 'discovery',
    hint: `Say what sets the tool apart from the others in the text it shows: ${SHOWN_TEXT}.`,
  },
  'missing-operation-id': {
    severity: 'warning',
    category: 'discovery',
    hint: 'Add a short operationId that says what the operation does: it becomes the name of the tool.',
  },
  'hashed-name': {
    severity: 'warning',
    category: 'discovery',
    hint: 'Write the operationId, or the name x-mcp sets, with letters (A to Z) or digits: the name of a tool has no other letters.',
  },
  'duplicate-name': {
    severity: 'warning',
    category: 'discovery',
    hint:
      'Give each operation an operationId that differs from the others in its letters (A to Z) or digits, ' +
      'or its own name where x-mcp or a toolNameGenerator sets it.',
  },
  'cut-name': {
    severity: 'info',
    category: 'discovery',
    hint: 'Shorten what the message names (64 characters fit by default), or raise maxToolNameLength.',
  },
  'unsafe-get': {
    severity: 'warning',
    category: 'discovery',
    hint:
      'If it does, declare it as POST, or set readOnlyHint to false in the annotations of x-mcp. ' +
      `If not, start the text the tool shows with what it returns: ${SHOWN_TEXT}.`,
  },
  'invalid-input-schema': {
    severity: 'error',
    category: 'inputs',
    hint: UNREAD_REFERENCE_HINT,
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
      `List the properties of the body in its schema ${CUT_OFF}, or say what its ` +
      'additionalProperties take if it is a map. Where any value is right, say "any value" in the description of ' +
      'the requestBody. Remove requestBody if the operation takes none.',
  },
  'untyped-inputs': {
    severity: 'warning',
    category: 'inputs',
    hint:
      'Give each parameter and body property a type of JSON Schema (integer, not int), a list its items, an ' +
      `object its properties, and a map what its additionalProperties take ${CUT_OFF}. ` +
      'Mark a property readOnly when everything in it is. Where any value is right, say "any value" in the description.',
  },
  'undescribed-inputs': {
    severity: 'info',
    category: 'inputs',
    hint:
      'Describe each parameter and each property of the body; a body that is a list, a text or a file, in its ' +
      'requestBody. OpenAPI 3.0 and Swagger 2.0 do not read a description next to a $ref: put the $ref in an allOf.',
  },
  'missing-request-example': {
    severity: 'info',
    category: 'inputs',
    hint:
      'Add an example to the schema of the body, or to its media type and generate with includeExamples. ' +
      'stripExamples removes both.',
  },
  'invalid-output-schema': {
    severity: 'error',
    category: 'outputs',
    hint: UNREAD_REFERENCE_HINT,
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
      `Give the response a schema that lists its properties ${CUT_OFF}, in the media type the tool shows: ` +
      'application/json, if it has that. A file needs only its media type (application/pdf), and in Swagger 2.0 ' +
      'also schema: { type: file }. If it returns nothing, declare 204.',
  },
  'missing-error-response': {
    severity: 'warning',
    category: 'outputs',
    hint: 'Declare the 4xx responses a caller can act on, or a default response, with a schema.',
  },
  'missing-error-schema': {
    severity: 'info',
    category: 'outputs',
    hint:
      `Write one error schema that lists its properties ${CUT_OFF}, and use it in every error response.`,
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

/** Keywords that do not say which values a schema takes, or only how many */
const SILENT_KEYWORDS = new Set([
  '$comment',
  '$defs',
  'default',
  'definitions',
  'deprecated',
  'description',
  'example',
  'examples',
  'externalDocs',
  'maxItems',
  'maxProperties',
  'minItems',
  'minProperties',
  'nullable',
  'readOnly',
  'title',
  'uniqueItems',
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
 * A text of a tool, to cut a part from. Generation joins some (a summary and
 * a description, a description and a note), and V8 keeps the parts until the
 * text is read, then all of it: cut from this copy, it does not stay in every
 * tool.
 */
const copyOf = (text: string): string => ` ${text}`;
/** `text` cut from a longer one as a text of its own: V8 keeps a cut as a view of all it was cut from */
const ownText = (text: string): string => ['', text, ''].join(' ').slice(1, -1);
/** Its first characters, without the blanks before them */
const startOfShown = (text: string, length = LONGEST_READ): string =>
  ownText(copyOf(text).slice(1, LONGEST_READ + 1).trimStart().slice(0, length));

/** The length of a short text. A character of Chinese, Japanese or Korean says at least as much as two letters. */
const lengthOf = (text: string): number =>
  text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, 'xx').length;

/** What a report reads of the description of a tool, which can be endless and the same in every tool */
interface ShownText {
  /**
   * The key for it in a map: of a long one its length and its two ends.
   * Engines tell texts past 16,383 characters apart only by comparing them.
   */
  key: string;
  /** Its first characters, without the blanks before them */
  start: string;
}

function readShown(text: string): ShownText {
  if (text.length <= 2 * LONGEST_READ) return { key: text, start: startOfShown(text) };
  const copy = copyOf(text);
  const start = copy.slice(1, LONGEST_READ + 1);
  // Not a template, which would keep the copy
  return { key: [text.length, start, copy.slice(-LONGEST_READ)].join(' '), start: ownText(start.trimStart()) };
}

/** `pageToken`, `page[token]` and `Page-Token` as `page_token` */
const snakeCase = (name: string): string =>
  startOf(name)
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z\d]+/g, '_')
    .replace(/^_|_$/g, '')
    .toLowerCase();

/** The names an input or a property goes by, in snake case: its own without `x_`, and its last part (`filter[limit]`) */
const namesOf = (key: string): string[] =>
  [key, key.split(/[[\].]+/).filter(Boolean).at(-1) ?? ''].map((name) => snakeCase(name).replace(/^x_/, ''));

/** Plurals that differ from their singular in more than the ending */
const SINGULARS = new Map([
  ['children', 'child'],
  ['indices', 'index'],
  ['matrices', 'matrix'],
  ['people', 'person'],
  ['quizzes', 'quiz'],
  ['shelves', 'shelf'],
  ['vertices', 'vertex'],
]);

/** The words of a name without their endings: `service` and `services`, `policy` and `policies` are the same */
const stemsOf = (name: string): string[] =>
  snakeCase(name).split('_').map((word) => (SINGULARS.get(word) ?? word).replace(/[eisy]+$/, ''));

/** The name of an input that pages through a list or limits it. `token` alone is no page, nor is `page_id` or `start_date`. */
const PAGING_NAME = new RegExp(
  `^(?:${[
    'after|before|continu(?:e|ation)|count|first|last|length|max|n|next|num|range|rows|since|size|skip|start|take|top(?:_[kn])?',
    '(?:(?:cur|current|max|next|start|starting)_?)?page(?:_?(?:count|current|cursor|index|info|key|length|limit|no|num|number|offset|size|start|token))*',
    'pag(?:eable|inate|ination|ing)\\w*|(?:\\w+_)?per_?page|(?:\\w+_)?cursor(?:_\\w+)?|(?:\\w+_)?marker',
    '(?:(?:record|result|row|start|sysparm)_)?offset(?:_token)?',
    '(?:(?:items?|max|query|records?|results?|rows?|sysparm)_)?limit',
    'starting_after|ending_before|search_after|(?:newer|older)_than|start_?(?:at|from|index|key|position|row)',
    '(?:after|before|first|last|last_seen|max|min|since|until)_id',
    '(?:continuation|resume|scroll|skip|sync)_?(?:id|key|token)',
    '(?:\\w+_)?next_?(?:\\w+_)?(?:cursor|id|key|link|token|ur[il])',
    '(?:batch|chunk|fetch|max|max_results?|nb|num|number_of|records?|results?|skip)_?(?:count|entries|items|keys|num|records|results|rows|size)',
    // The page and the limit of other languages: `itensPorPagina`, `seite`, `par_page`
    '(?:\\w+_)?(?:pagina|seite)(?!_id$)\\w*|(?:\\w+_)?par_page|limite',
  ].join('|')})$`,
);

/**
 * The last word of a name that can be an edge of a period, which limits a list
 * too: `from` and `to`, `start_time` and `end_time` or `duration`,
 * `created_after` and `created_before`. Least and most are edges only of a
 * date or a time.
 */
const PERIOD_EDGE = new RegExp(
  `^(?:\\w+_)?(?:date|time)?(?:${[
    '(after|begin|from|gte?|oldest|since|starts?|min_?(?:date|time)\\w*|(?:date|time)_min)',
    '(before|duration|ends?|latest|lte?|to|until|max_?(?:date|time)\\w*|(?:date|time)_max)',
  ].join('|')})(?:date|time)?(?:_|$)`,
);

/** What names one thing: `id`, `symbol`. A list of them names things, and one of `tags` or `statuses` is a filter. */
const NAMES_THINGS = /(?:^|_)(?:code|id|key|name|slug|symbol|uuid)s?$/;

/** The name of a period, which limits a list when a call has to say it. A date alone is a day, but not one like `as_of_date`. */
const PERIOD_NAME = /(?:^|_)(?:period|(?:date|time)_?(?:frame|range|span|window)|(?<!as_of_)date|day|hour|month|quarter|week|year)s?$/;

/** What an answer says about a list in it or about the call, besides what `PAGING_NAME` has: `total`, `has_more` */
const ABOUT_A_LIST = new RegExp(
  `^(?:${[
    '(?:first|has|is|last|next|prev|previous)_\\w+|\\w+_(?:count|id)|total(?:_(?:elements|entries|hits|items|pages|records|results|rows|size))?',
    'code|infos|kind|_?links|\\w*meta_?data|more|object|ok|prev|previous|schemas|self|status|success|timestamp|type|ur[il]',
  ].join('|')})$`,
);

/** What a parameter that says who calls is named. In a header a prefix can come first: `shop-api-key`. */
const CREDENTIAL_NAME = new RegExp(
  `^(\\w+_)?(?:${[
    '(?:access|api|app|application|auth|subscription)_?key',
    '(?:access|api|auth|authentication|bearer|oauth|private)_?token',
    'authorization|client_secret',
  ].join('|')})$`,
);

/** What a query parameter is named that can say who calls or what the call is about: its description tells */
const AMBIGUOUS_NAME = /^(?:app_?key|application_?key|key|token)$/;
const CREDENTIAL_TEXT = /\b(?:access|api|bearer|auth|oauth2?|authentication|authorization)[ -]?(?:key|token)\b/i;

/** A description that says any value is right. No type is missing then. */
const TAKES_ANYTHING = new RegExp(
  [
    '\\b(?:arbitrary|free[- ]?form|keys? and values?|(?:key|name)[-\u2013/:]values?|(?:key|name) values? pairs?)\\b',
    // `Any JSON value`, `with any keys`, `any key you like`. Not `if any data is wrong`, `any of the values` or `any properties not sent stay`
    "(?<!(?:\\b(?:if|not|without)|n't) (?:\\w+ )?)\\b(?:anything|any (?!of )(?:\\w+ ){0,2}(?:data|JSON|object|type|values?|" +
      '(?:keys?|propert(?:y|ies))(?=(?! \\w)| (?:you (?:choose|like|need|want|wish)|(?:are|is|can be) (?:accepted|allowed|used))\\b))|' +
      'with any (?:\\w+ )?(?:keys|properties))\\b' +
      '(?! (?:(?:is|are|will be) (?:ignored|invalid|missing|not|refused|rejected|wrong)|answers?|causes?|fails?|not|omitted|returns?)\\b)',
    // `Has to be a valid, non-empty JSON value`, `A valid JSON object.` Not `The order, as valid JSON` or `Valid JSON of the order`
    '\\b(?:accepts?|be|contains?|is|takes?) (?:an? )?\\[?valid\\W{1,3}(?:\\S+\\s+){0,2}\\[?JSON\\b',
    '^(?:an? )?valid JSON(?: \\w+)?\\b(?! \\w)',
  ].join('|'),
  'i',
);

/**
 * Any format, XML, and SOAP, which is an envelope: as with JSON, only a schema
 * says what is in it. Not every `+xml`: a feed (`application/rss+xml`) or a
 * page (`application/xhtml+xml`) says what it is.
 */
const ANY_OR_XML = /^(?:\*|(?:application\/(?:soap\+)?|text\/)xml\s*(?:;|$))/i;

/** Properties of an answer that are not what it returns: they tell about the call, or hold related objects (JSON:API's `included`) */
const REPORT_NAMES = new Set(['errors', 'included', 'links', 'messages', 'meta', 'warnings']);

/** How a description starts when the operation changes something: `Revokes a token.`, not `Posts a user has liked.` */
const CHANGES_SOMETHING = new RegExp(
  `^(?:${[
    'activate|add|approve|archive|assign|block|cancel|change|clear|close|create|deactivate|delete|den(?:y|ies)|destroy',
    'disable|dismiss|enable|import|insert|install|invite|join|lock|merge|modif(?:y|ies)|move|mute|pause|post|publish',
    'purge|push|register|reject',
    'remove|rename|replace|reset|restart|restore|resume|revoke|rotate|save|schedule|send|set|share|start|stop',
    'suspend|sync|terminate|transfer|trigger|uninstall|unlock|update|upload',
  ].join('|')})(?:e?s)?\\s+(?:a|all|an|any|existing|multiple|new|one|the|this|your)\\b(?!\\s+\\w+\\s+(?:can|had|has|have|is|was)\\b)`,
  'i',
);

/** What `maxProperties` or a client target adds to a description: it describes nothing */
const ADDED_NOTES = new RegExp(
  [
    '\\[\\d+ additional propert(?:y|ies) omitted: exceeds maxProperties\\]',
    'May be null\\.',
    'Alternative types accepted: [\\w, ]+\\.',
    '\\b\\d+ alternative schema variant\\(s\\) omitted for client compatibility:(?: (?:type \\w+|variant \\d+)[;.])*',
    '\\(format: [^)]*\\)',
    '\\[(?:Circular|External|Unresolvable) \\$ref .*',
  ].join('|'),
  'g',
);

/** Types that say nothing without the properties of the object or the items of the list */
const CONTAINER_TYPES = new Set<unknown>([undefined, 'array', 'null', 'object']);

/** The types of a schema. JSON Schema has seven: a longer list is a mistake, and can be endless. */
function typesOf(schema: unknown): unknown[] {
  const type = ownProperty(schema, 'type');
  return Array.isArray(type) ? type.slice(0, 10) : [type];
}

const hasType = (schema: unknown, type: string): boolean => typesOf(schema).includes(type);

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

/** The properties a schema names, each with its schema in every part that has it */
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

/**
 * Adds to `names` the properties an object has to have: a schema of a tool
 * asks for them itself, in a part, or in every alternative. Generation refuses
 * one too deep for this.
 */
function addRequired(schema: unknown, names: Set<unknown>): Set<unknown> {
  const listOf = (keyword: string): unknown[] => [ownProperty(schema, keyword) ?? []].flat();
  for (const name of listOf('required')) names.add(name);
  const [parts, ...choices] = ['allOf', 'anyOf', 'oneOf'].map(listOf);
  // One alternative is no choice, and many can stand in one another
  for (const part of [parts, ...choices.filter(({ length }) => length === 1)].flat()) addRequired(part, names);
  for (const alternatives of choices.filter(({ length }) => length > 1)) {
    const [first, ...others] = alternatives.map((alternative) => addRequired(alternative, new Set()));
    for (const name of first) if (others.every((other) => other.has(name))) names.add(name);
  }
  return names;
}

const isDetailed = (schema: unknown, reads = UNLIMITED): boolean => propertiesOf(schema, reads).size > 0;

/** Whether the description of a schema says that any value is right. Not when a depth cut took out what it is about. */
function takesAnything(schema: unknown, match: Run['match']): boolean {
  const description = ownProperty(schema, 'description');
  if (typeof description !== 'string') return false;
  const text = startOfShown(description);
  // One that long says something, unless it only looks long
  if (description.length > LONGEST_READ) return text !== '';
  return match(TAKES_ANYTHING, text) !== null && !text.includes(TRUNCATION_NOTE);
}

/**
 * Whether a schema does not say what it takes: any value, an object without
 * named properties, or a list or a combination of such. An object that is
 * closed takes only `{}`, and says so unless `ignoresClosed`. Without `match`,
 * no description counts.
 */
function isOpen(root: unknown, ignoresClosed: boolean, { match, reads }: Pick<Run, 'reads'> & Partial<Pick<Run, 'match'>>): boolean {
  // Alone it says all there is to say; in a combination, nothing about the other schemas
  if (ownProperty(root, 'type') === 'null') return false;
  const schemas = new Set([root]);
  // Grows while it is read
  for (const schema of schemas) {
    if (!isSpecObject(schema)) continue;
    if (!typesOf(schema).every((name) => CONTAINER_TYPES.has(name))) return false;
    // In `x-variants` a client target keeps the alternatives of an answer
    const { type: _, properties, required = [], additionalProperties, items, allOf, anyOf, oneOf, 'x-variants': variants, ...rest } = schema;
    const names = [isSpecObject(properties) ? Object.keys(properties) : [], required].flat(2);
    const keywords = Object.keys(rest);
    const parts = [additionalProperties, items, allOf, anyOf, oneOf, variants].flat().filter((part) => part !== undefined);
    reads.left -= names.length + keywords.length + parts.length;
    const isClosed = additionalProperties === false && !ignoresClosed;
    const constrains = keywords.some((key) => !SILENT_KEYWORDS.has(key) && !key.startsWith('x-'));
    if (names.length > 0 || isClosed || constrains || reads.left < 0) return false;
    if (match !== undefined && takesAnything(schema, match)) return false;
    for (const part of parts) schemas.add(part);
  }
  return true;
}

/**
 * Whether the schema of a property leads back to an object that has it, as the
 * `children` of a category do. A tool has `{}` there, any value: nothing can
 * spell that out, so nothing is missing in the document.
 */
function leadsBack(property: unknown, name: string, reads: Reads): boolean {
  const schemas = new Set([property]);
  // Grows while it is read
  for (const schema of schemas) {
    reads.left--;
    if (ownProperty(ownProperty(schema, 'properties'), name) === property || reads.left < 0) return true;
    for (const keyword of ['additionalProperties', 'allOf', 'anyOf', 'items', 'oneOf']) {
      for (const part of [ownProperty(schema, keyword) ?? []].flat()) schemas.add(part);
    }
  }
  return false;
}

/** The schema of a body as the document has it */
function bodySchema({ operation }: OperationEntry, { serialization }: ParameterMapper): unknown {
  const media = ownProperty(ownProperty(operation.requestBody, 'content'), String(serialization?.contentType));
  return ownProperty(media, 'schema');
}

/** The letters and digits of a description or a name, without the notes the library adds */
const lettersOf = (text: string): string =>
  text.replace(TRUNCATION_NOTE, '').replace(ADDED_NOTES, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Whether the description of an input, or of a schema it combines, says more than its name does. A `$ref` can lead to one. */
function isDescribed(root: unknown, name: string, run: Run): boolean {
  for (const schema of combined(root)) {
    if (isReferenceObject(schema)) return true;
    const description = ownProperty(schema, 'description');
    if (typeof description !== 'string') continue;
    const letters = run.lettersOf(startOfShown(description));
    if (letters !== '' && letters !== run.lettersOf(startOf(name))) return true;
  }
  return false;
}

/**
 * Whether a parameter says who calls, which is not the agent's to know. No
 * security scheme can be in a path or a body, and one in a query that the text
 * of the tool names (`Revoke an access token`) is what the call is about.
 */
function isCredential(
  { type, key }: ParameterMapper,
  schema: unknown,
  { text, asksFor }: { text: string; asksFor: (name: string) => boolean },
  run: Run,
): boolean {
  if (type === 'path' || type === 'body') return false;
  const [name] = run.namesOf(startOf(key));
  const match = run.match(CREDENTIAL_NAME, name);
  if (type !== 'query') return name === 'token' || match !== null;

  if (text.includes(`_${name}_`)) return false;
  if (run.match(AMBIGUOUS_NAME, name)) {
    const description = ownProperty(schema, 'description');
    return typeof description === 'string' && run.match(CREDENTIAL_TEXT, startOfShown(description, 200)) !== null;
  }
  if (match === null || match[1] !== undefined) return false;
  // An app has both. Alone it is the secret of one thing, such as a payment
  return name !== 'client_secret' || asksFor('client_id');
}

/** Whether a body is a text or a file, as its media type says: its schema needs no type. A `*` says nothing. */
function isRaw({ wholeBody, serialization }: ParameterMapper, schema: unknown): boolean {
  const mediaType = serialization?.contentType ?? '*';
  if (!wholeBody || mediaType.startsWith('*') || ownProperty(schema, 'type') !== undefined) return false;
  return ['binary', 'text'].includes(String(classifyBodyMediaType(mediaType)));
}

/** What an agent fills in: a parameter, or a property of the body */
interface Input {
  /** As a message names it */
  label: string;
  /** Its own name in the request */
  key: string;
  type: ParameterMapper['type'];
  required: boolean;
  /** More than one when several schemas the body combines have the property */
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

function readInputs({ tool, path, pathItem, entry }: ToolOperation, run: Run): ToolInputs {
  const isTyped = (schema: unknown): boolean => !isOpen(schema, run.closesObjects, run);
  const about = {
    text: `_${snakeCase(run.descriptions.get(tool)!.start)}_`,
    asksFor: once((name: string) => tool.mapper.some(({ key }) => run.namesOf(startOf(key))[0] === name)),
  };
  const holdsBody = (mapping: ParameterMapper, property: string): boolean =>
    mapping.type === 'body' && run.leadsBack(bodySchema(entry, mapping))(property);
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
    if (mapping.security !== undefined || schema === undefined) continue;

    const slot = declared.get(`${mapping.wholeQuery ? 'querystring' : type} ${name}`);
    const origin = slot?.level === 'path' ? ' (declared on the path)' : '';
    const label = `${inputKey}${origin}`;
    const needsNoType = isRaw(mapping, schema);
    if (isCredential(mapping, schema, about, run)) {
      credentials.push(label);
    } else if (mapping.wholeBody && !needsNoType && isOpen(schema, true, run)) {
      emptyBody = mapping;
    } else if ((mapping.wholeBody || mapping.wholeQuery) && isDetailed(schema)) {
      // A body that stays whole, with alternatives for example, is filled in property by property too
      const needed = addRequired(schema, new Set());
      for (const [property, schemas] of propertiesOf(schema)) {
        inputs.push({
          label: `${inputKey}.${property}${origin}`,
          key: property,
          type,
          required: required && needed.has(property),
          schemas,
          // One part can type and describe what another only narrows
          isTyped: schemas.some(isTyped) || holdsBody(mapping, property),
          isDescribed: schemas.some((one) => isDescribed(one, property, run)),
        });
      }
    } else {
      // A parameter without a schema is invalid, and made a plain string input
      const isBare = slot !== undefined && ['schema', 'content'].every((key) => ownProperty(slot.parameter, key) === undefined);
      inputs.push({
        label,
        key: name,
        type,
        required,
        schemas: [schema],
        isTyped: needsNoType || (!isBare && isTyped(schema)) || holdsBody(mapping, name),
        isDescribed: isDescribed(schema, name, run) || (type === 'path' && saysWhose(name, path)),
      });
    }
  }
  return { inputs, credentials, emptyBody };
}

/** Why no client can use a schema with these `$ref`s */
const leadsOut = (references: string[]): string =>
  `has a $ref to something outside it, which no client can follow: ${listNames(references, LONGEST_NAME)}.`;

function discoveryIssues({ tool, takenName, path, entry }: ToolOperation, { options, descriptions }: Run): ScoreIssue[] {
  const { operation } = entry;
  const { start, names } = descriptions.get(tool)!;
  const issues: ScoreIssue[] = [];
  const overrides = extractExtensionSettings(operation);

  const own = overrides.description ?? (textOf(operation.summary)?.trim() || textOf(operation.description)?.trim());
  if (!own || own === `${wireMethod(entry.method)} ${path}`) {
    const message = 'Nothing says what the operation does: the agent reads only its method and path.';
    issues.push(issue('missing-description', 20, message));
  } else {
    if (tool.description.length < SHORT_DESCRIPTION && lengthOf(tool.description) < SHORT_DESCRIPTION) {
      const message = `The description has only ${tool.description.length} characters: '${messageText(tool.description)}'.`;
      issues.push(issue('vague-description', 5, message));
    }
    // Names one: listing the others for each tool would be quadratic
    const other = names.find((name) => name !== tool.name);
    if (other !== undefined) {
      const message = `${names.length - 1} other tool(s) have the same description, such as '${other}'.`;
      issues.push(issue('shared-description', 5, message));
    }
  }

  const id = overrides.name || textOf(operation.operationId);
  if (takenName !== undefined) {
    const message = `Another tool already has the name '${takenName}', so this one ends in a hash.`;
    issues.push(issue('duplicate-name', 8, message));
  } else if (options.namingStrategy?.toolNameGenerator === undefined) {
    const source = overrides.name ? 'name in x-mcp' : 'operationId';
    if (!id) {
      const message = 'The operation has no operationId: the tool is named after its method and path.';
      issues.push(issue('missing-operation-id', 10, message));
    } else if (!/[A-Za-z\d.-]/.test(id)) {
      const message = `The ${source} has no character the name of a tool can have, so the name is a hash.`;
      issues.push(issue('hashed-name', 10, message));
    } else if (/(?:^|_)[\da-f]{8}$/.test(tool.name) && !id.includes(tool.name.slice(-8))) {
      const message = `The ${source} has ${id.length} characters, so the name is cut and ends in a hash.`;
      issues.push(issue('cut-name', 3, message));
    }
  }

  // An author who sets the annotation has answered the question
  const isInferred = overrides.annotations?.readOnlyHint === undefined;
  if (tool.annotations?.readOnlyHint && isInferred && CHANGES_SOMETHING.test(startOf(start))) {
    const message =
      `The tool says it is read-only, as its method is ${wireMethod(entry.method)}, so a client can run it without asking. ` +
      `Its description says it changes something: '${messageText(start, 200)}'.`;
    issues.push(issue('unsafe-get', 10, message));
  }
  return issues;
}

function inputIssues({ tool, entry }: ToolOperation, { inputs, credentials, emptyBody }: ToolInputs, run: Run): ScoreIssue[] {
  const issues: ScoreIssue[] = [];
  const outside = outsideReferences(tool.inputSchema, run.referenceTexts);
  if (outside.length > 0) {
    issues.push(issue('invalid-input-schema', 30, `The input schema ${leadsOut(outside)}`));
  }

  if (credentials.length > 0) {
    const message = `The agent has to fill in a credential itself: ${listNames(credentials, LONGEST_NAME)}.`;
    issues.push(issue('credential-input', 10, message));
  }

  const schemaOf = ({ inputKey }: ParameterMapper): unknown => ownProperty(tool.inputSchema.properties, inputKey);
  if (emptyBody !== undefined) {
    // Read from the document, as a client target can have closed the object
    const takesNothing = ownProperty(bodySchema(entry, emptyBody), 'additionalProperties') === false;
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
  if (isNested && !tool.mapper.some((mapping) => mapping.type === 'body' && hasExample(schemaOf(mapping)))) {
    issues.push(issue('missing-request-example', 3, 'The body has nested objects, and the agent sees no example of it.'));
  }
  return issues;
}

/** What a response says of the answer */
interface Answer {
  /** An empty one says that nothing is returned */
  isEmpty: boolean;
  /** Whether it says what is returned: with a schema, the schema of a stream's items, or a format that needs none (`image/png`) */
  isDescribed: boolean;
  /** The one of the media type the tool shows */
  schema?: unknown;
}

/** Whether a value can be a schema: another one, as `null`, is read as none */
const isSchema = (value: unknown): boolean => typeof value === 'boolean' || isSpecObject(value);

/** A reference that was not read says nothing about the answer, so it gets the benefit of the doubt */
const UNREAD_ANSWER: Answer = { isEmpty: false, isDescribed: true };

function readAnswer(response: unknown, run: Pick<Run, 'match' | 'reads'>): Answer {
  if (isReferenceObject(response)) return UNREAD_ANSWER;
  const content = ownProperty(response, 'content');
  if (!isSpecObject(content)) return { isEmpty: false, isDescribed: false };
  const mediaType = responseMediaType(content);
  if (mediaType === undefined) return { isEmpty: true, isDescribed: false };

  // As OpenAPI 3.2 allows
  if (isReferenceObject(content[mediaType])) return UNREAD_ANSWER;
  const schema = ownProperty(content[mediaType], 'schema');
  const needsSchema = isJsonMediaType(mediaType) || ANY_OR_XML.test(mediaType);
  const isStream = Object.values(content).some((media) => isSchema(ownProperty(media, 'itemSchema')));
  // The tool shows the description of the response where its schema has none
  const own = ownProperty(schema, 'description');
  const description = typeof own === 'string' && own ? own : responseDescription(response);
  const isAnything = isSchema(schema) && takesAnything({ description }, run.match);
  return { isEmpty: false, isDescribed: !needsSchema || isStream || isAnything || !isOpen(schema, false, run), schema };
}

/** What the tool shows of each response, by its status: of several, a client target keeps the schemas in `x-variants` */
function shownResponses(outputSchema: unknown): Map<unknown, unknown> {
  const schemas = [outputSchema, ownProperty(outputSchema, 'anyOf'), ownProperty(outputSchema, 'x-variants')].flat();
  return new Map(schemas.map((schema) => [ownProperty(schema, 'x-status-code'), schema]));
}

/** A list without a limit in an answer */
interface EndlessList {
  /** The property that holds it, or none when the answer is the list */
  name?: string;
  /** What the path has to name for the call to be for this list: something else than what is about a list stands beside it */
  stem?: string;
}

/**
 * The list without a limit an answer is, or has in a property that lists
 * objects. Only where `lint()` sees one too (`returnsList`: exactly one such
 * property, and no `id` beside it), and, as it costs points here, only when
 * the objects of the property name their own properties: some APIs describe
 * the result of every call as an object, a list or a text.
 */
function endlessList(schema: unknown, { reads, namesOf, match }: Pick<Run, 'reads' | 'namesOf' | 'match'>): EndlessList | undefined {
  // `items: false` closes a tuple
  const isEndless = (value: unknown): boolean =>
    hasType(value, 'array') && ownProperty(value, 'maxItems') === undefined && ownProperty(value, 'items') !== false;
  const listsObjects = (value: unknown): boolean => isEndless(value) && isDetailed(ownProperty(value, 'items'), reads);
  let list: EndlessList = {};
  if (!isEndless(schema)) {
    const properties = [...propertiesOf(schema, reads)].filter(([name]) => !REPORT_NAMES.has(name));
    const found = properties.find(([, schemas]) => schemas.some(listsObjects));
    if (found === undefined) return undefined;
    const isPage = properties.every((property) => {
      const [name] = namesOf(startOf(property[0]));
      return property === found || match(ABOUT_A_LIST, name) || match(PAGING_NAME, name);
    });
    list = { name: found[0], ...(!isPage && { stem: stemsOf(found[0]).at(-1) }) };
  }
  return returnsList(schema, reads) ? list : undefined;
}

/** What a path says about the calls to it */
interface Place {
  /** `/orders/{id}` returns one order: a list inside it is not one to page through */
  isOne: boolean;
  /** The words of the path, by `stemsOf` it */
  stems: string[];
}

const lastSegment = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? '';

const readPlace = (path: string): Place => ({
  isOne: lastSegment(path).includes('{'),
  // The end of a long path says what the call is for
  stems: path.slice(-LONGEST_READ).split('/').filter(Boolean).flatMap(stemsOf),
});

/** Whether the name of a parameter in a path says all there is: `site_id` in `/sites/{site_id}` */
function saysWhose(name: string, path: string): boolean {
  if (!NAMES_THINGS.test(snakeCase(name))) return false;
  const thing = stemsOf(name).slice(0, -1);
  const index = path.indexOf(`{${name}}`);
  // In `/shops/{shop_id}.json` and `/shops('{shop_id}')` too
  const before = stemsOf(lastSegment(path.slice(Math.max(0, index - LONGEST_NAME), index)));
  // As many words as both have: `guild_event_id` in `/events/{guild_event_id}` says more than the path
  const words = Math.min(thing.length, before.length);
  return words > 0 && thing.slice(-words).join() === before.slice(-words).join();
}

/** Whether the inputs of a call limit the list it returns: by a page, a period, or what they name */
function limitsList(inputs: Input[], { namesOf, match }: Run): boolean {
  // A path parameter (`/pages/{page}/notes`) names a thing, not a part of the list
  const asked = inputs.filter(({ type }) => type !== 'path');
  const parameters = asked.map(({ key, schemas: [schema] }) => ({ name: startOf(key), schema }));
  if (paginationParameters(parameters).length > 0) return true;

  // An object pages by its properties
  const names = asked
    .flatMap(({ key, schemas }) => [key, ...schemas.flatMap((schema) => [...propertiesOf(schema).keys()])])
    .flatMap((key) => namesOf(startOf(key)));
  if (names.some((name) => match(PAGING_NAME, name))) return true;

  // A path can name a period too: `/calendar/{year}/{month}/events`
  const own = inputs.map((input) => ({ ...input, name: namesOf(startOf(input.key))[0] }));
  const edges = [...names, ...own.map(({ name }) => name)].map((name) => match(PERIOD_EDGE, name) ?? []);
  if (edges.some(([, first]) => first !== undefined) && edges.some(([, , last]) => last !== undefined)) return true;
  return own.some(({ name, type, required, schemas }) => {
    if (!required) return false;
    // A date in a header is that of the request
    if (type !== 'header' && type !== 'cookie' && PERIOD_NAME.test(name) && !match(PERIOD_EDGE, name)) return true;
    const isList = /(?:^|_)ids$/.test(name) || schemas.some((schema) => hasType(schema, 'array'));
    return type !== 'path' && isList && NAMES_THINGS.test(name);
  });
}

function outputIssues(operation: ToolOperation, inputs: Input[], run: Run): ScoreIssue[] {
  const outside = outsideReferences(operation.tool.outputSchema, run.referenceTexts);
  const invalid = outside.length === 0 ? [] : [issue('invalid-output-schema', 25, `The output schema ${leadsOut(outside)}`)];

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
  // A 304 is no answer of its own, and any other redirect only where no 2xx is, or a 202 says that the answer comes later
  const answers = inClass('2');
  const redirects = answers.every(([key]) => key === '202') ? inClass('3').filter(([key]) => key !== '304') : [];
  const declaredSuccesses = [...answers, ...redirects];
  // `default` stands for success only when none is declared, and always for errors
  const successes = declaredSuccesses.length > 0 ? declaredSuccesses : byDefault;
  const errors = [...inClass('4', '5'), ...byDefault];
  const isHead = entry.method === 'head';
  const isRead = entry.method === 'get' || entry.method === 'query';

  // The answer to a HEAD request has no body, nor has a 204, a 205 or a redirect. In Swagger 2.0 one without a schema has none, but a read that returns nothing is an omission
  const isEmpty = ([key, response]: [string, unknown]): boolean =>
    isHead ||
    /^(?:20[45]|3)/.test(key) ||
    run.answerOf(response).isEmpty ||
    (run.isSwagger2 && !isRead && ownProperty(response, 'content') === undefined);

  const shown = shownResponses(tool.outputSchema);
  const isShown = ([key, response]: [string, unknown]): boolean => {
    const { isDescribed, schema } = run.answerOf(response);
    if (!isDescribed) return false;
    // Unless a depth cut left nothing of its schema. The tool gives `default` as 0
    const left = shown.get(readStatusKey(key) ?? 0);
    return left === undefined || !isOpen(left, run.closesObjects, run) || run.isOpenInTool(schema);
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
  } else if (!isHead && !errors.some((error) => run.answerOf(error[1]).isEmpty || isShown(error))) {
    const message = `The error responses (${keysOf(errors)}) do not say what they return.`;
    issues.push(issue('missing-error-schema', 5, message));
  }

  const { isOne, stems } = run.placeOf(path);
  if (isRead && !isOne) {
    // As for `lint()`, a redirect returns none: a 300 lists where else to go
    const lists = successes
      .filter((success) => !redirects.includes(success))
      .map(([, response]) => run.endlessList(run.answerOf(response).schema));
    // `/subscription` with `{ plan, invoices }` returns one thing: the call is for a list that stands alone, or that the path names
    const list = lists.find((one) => one !== undefined && (one.stem === undefined || stems.includes(one.stem)));
    if (list !== undefined && !limitsList(inputs, run)) {
      const holder = list.name === undefined ? 'the answer' : `'${messageText(list.name, LONGEST_NAME)}'`;
      const message = `Nothing limits how many items ${holder} holds, and no input pages through them.`;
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
  const namesWith = once((_description: string): string[] => []);
  const descriptions = new Map<McpOpenAPITool, { start: string; names: string[] }>();
  for (const { tool } of operations) {
    if (tool === undefined) continue;
    const { key, start } = readShown(tool.description);
    const names = namesWith(key);
    names.push(tool.name);
    descriptions.set(tool, { start, names });
  }

  // As if there were 1,000 more, so that a small document can have a large response
  const reads = { left: READS_PER_OPERATION * (operations.length + 1000) };
  const closesObjects = options.target === 'openai';
  const matchesOf = once((pattern: RegExp) => once((name: string) => pattern.exec(name)));
  const names = { namesOf: once(namesOf), match: (pattern: RegExp, name: string) => matchesOf(pattern)(name) };
  const run: Run = {
    options,
    isSwagger2,
    closesObjects,
    descriptions,
    reads,
    leadsBack: once((body) => {
      const properties = propertiesOf(body, reads);
      return once((name) => (properties.get(name) ?? []).some((property) => leadsBack(property, name, reads)));
    }),
    answerOf: once((response) => readAnswer(response, { reads, ...names })),
    endlessList: onceBySchema((schema) => endlessList(schema, { reads, ...names })),
    isOpenInTool: once((schema) => isOpen(schema, closesObjects, { reads })),
    placeOf: once(readPlace),
    lettersOf: once(lettersOf),
    ...names,
    referenceTexts: referenceTexts(),
  };
  const unread: ToolScore[] = [];
  const tools = operations.map((operation) => {
    const score = scoreOperation(operation, run);
    if (operation.tool !== undefined && reads.left <= 0) unread.push(score);
    return score;
  });
  const sum = (value: (tool: ToolScore) => number): number => tools.reduce((total, tool) => total + value(tool), 0);
  const mean = (value: (tool: ToolScore) => number): number => sum(value) / Math.max(1, tools.length);
  const toolNames = (some: ToolScore[]): string[] => some.flatMap(({ name }) => name ?? []);

  const invalid = toolNames(tools.filter((tool) => tool.issues.some(({ code }) => code.startsWith('invalid-'))));
  const earned = Math.round(mean((tool) => tool.score));
  const score = errors.length > 0 || invalid.length > 0 ? Math.min(earned, UNUSABLE_MAX_SCORE) : earned;
  const toolCount = toolNames(tools).length;
  const tokens = sum((tool) => tool.tokens);

  const issues: ScoreIssue[] = [];
  const fixes: ScoreFix[] = [];
  const addError = (error: ScoreIssue, affected: number): void => {
    issues.push(error);
    fixes.push({ code: error.code, tools: affected, gain: error.points, hint: error.hint });
  };
  if (errors.length > 0) {
    // Every error of the validator has a path
    const [{ message: first, path }] = errors;
    const count = errors.length > MAX_DIAGNOSTICS ? `more than ${MAX_DIAGNOSTICS}` : errors.length;
    const message =
      `The document has ${count} validation error(s), and generateTools() refuses it by default. ` +
      `The first: ${messageText(first, 300)} (at ${messageText(path!, 300)})`;
    addError(issue('invalid-document', earned - score, message), tools.length);
  }
  if (invalid.length > 0) {
    const message =
      `${invalid.length} tool(s) have a schema no client can read: ${listNames(invalid)}. ` +
      'One can be enough for a client, or the API of a model, to refuse all tools.';
    addError(issue('invalid-tool-schemas', earned - score, message), invalid.length);
  }
  if (tools.length === 0) {
    addError(issue('no-operations', 100, 'No operation is left to make a tool of.'), 0);
  }
  if (unread.length > 0) {
    const message =
      `The inputs and responses of ${unread.length} of ${toolCount} tool(s) were not read to the end, as reading them ` +
      `all could take minutes, so the score can be too high: ${listNames(toolNames(unread))}.`;
    issues.push(issue('unread-schemas', 0, message));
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
